/**
 * Integration: Phase 3 catalog / inventory server actions, queries, CSV routes, and product image
 * storage against the local stack with real Supabase sessions. Only Next's request plumbing is
 * stubbed. Creates uniquely-named SKUs in Tenant #1 (local only; `npm run test:db` resets).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import { sql } from "drizzle-orm";
import postgres from "postgres";

import { connectAuthenticator, createAuthUser, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  },
});
mock.module("next/cache", { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (url: string) => {
      throw new RedirectSignal(url);
    },
    notFound: () => {
      throw new Error("notFound");
    },
    forbidden: () => {
      throw new Error("forbidden");
    },
  },
});

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";

const { withVerifiedTenant } = await import("@/lib/db/pool");
const { getServerSessionContext } = await import("@/lib/auth/server");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const queries = await import("@/lib/catalog/queries");

/** Product delete requires the row version the caller loaded (Phase 5A). */
async function versionOf(productId: string): Promise<string> {
  const detail = await queries.getProductDetail(productId);
  assert.ok(detail, "product detail");
  return detail.product.updatedAt;
}
const catalogExport = await import("@/app/(dashboard)/catalog/export/route");
const inventoryExport = await import("@/app/(dashboard)/inventory/export/route");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

let creds: Map<string, { email: string; password: string }>;

async function as(key: string): Promise<void> {
  const c = creds.get(key);
  assert.ok(c, `dev user ${key}`);
  requestState.jar = await signInJar(c.email, c.password);
}

async function inTenant<T>(fn: Parameters<typeof withVerifiedTenant<T>>[2]): Promise<T> {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, TENANT_ONE, fn);
}

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it-${label}-${randomUUID()}`;

let wh1: string;
let wh2: string;
let productId: string;

describe("phase 3 catalog + inventory", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    const warehouses = await queries.listWarehouses();
    assert.ok(warehouses.length >= 2, "seed has two Tenant #1 locations");
    wh1 = warehouses[0]!.id;
    wh2 = warehouses[1]!.id;
  });

  it("creates a product with lb/in converted to canonical kg/cm and logs it", async () => {
    await as("admin");
    const res = await catalog.createProductAction({
      sku: `IT-${RUN}-A`,
      name: "Integration Tee",
      barcode: "4006381333931",
      barcodeType: "ean13",
      costPrice: "120.50",
      sellingPrice: "499",
      mrp: "599",
      weight: "2.2046",
      weightUnit: "lb",
      length: "10",
      width: "4",
      height: "1",
      dimensionUnit: "in",
      hsnSac: "6109",
      reorderPoint: 5,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    productId = res.data.productId;
    const rows = await inTenant((tx) =>
      tx.execute<{ weight_kg: string; length_cm: string; n: number }>(sql`
        select p.weight_kg::text as weight_kg, p.length_cm::text as length_cm,
          (select count(*)::int from public.audit_logs a
           where a.action = 'catalog.product_created' and a.entity_id = ${productId}) as n
        from public.products p where p.id = ${productId}`)
    );
    assert.equal(rows[0]?.weight_kg, "1.0000");
    assert.equal(rows[0]?.length_cm, "25.4000");
    assert.equal(rows[0]?.n, 1);

    const dup = await catalog.createProductAction({ sku: `IT-${RUN}-A`, name: "dup" });
    assert.equal(dup.ok, false);
    if (!dup.ok) {
      assert.equal(dup.error, "duplicate");
      assert.deepEqual(dup.fieldErrors, { sku: ["duplicate"] });
    }

    const badGtin = await catalog.createProductAction({
      sku: `IT-${RUN}-B`, name: "bad", barcode: "4006381333932", barcodeType: "ean13",
    });
    assert.equal(badGtin.ok, false);
  });

  it("rejects a stale update and accepts a fresh one", async () => {
    await as("ops");
    const stale = await catalog.updateProductAction({
      productId, sku: `IT-${RUN}-A`, name: "Renamed", expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.error, "stale");
    const detail = await queries.getProductDetail(productId);
    assert.ok(detail);
    const fresh = await catalog.updateProductAction({
      productId, sku: `IT-${RUN}-A`, name: "Renamed", costPrice: "120.5", sellingPrice: "499",
      expectedUpdatedAt: detail.product.updatedAt,
    });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
  });

  it("receives stock idempotently, refuses oversell, and logs once", async () => {
    await as("ops");
    const k = key("receipt");
    const first = await inventory.adjustStockAction({
      warehouseId: wh1, productId, movementType: "receipt", quantityDelta: "10", idempotencyKey: k,
    });
    const again = await inventory.adjustStockAction({
      warehouseId: wh1, productId, movementType: "receipt", quantityDelta: "10", idempotencyKey: k,
    });
    assert.equal(first.ok && again.ok, true, JSON.stringify([first, again]));
    if (!first.ok || !again.ok) return;
    assert.equal(first.data.replayed, false);
    assert.equal(again.data.replayed, true);
    assert.equal(first.data.operationId, again.data.operationId);

    const reused = await inventory.adjustStockAction({
      warehouseId: wh1, productId, movementType: "receipt", quantityDelta: "11", idempotencyKey: k,
    });
    assert.equal(reused.ok, false);
    if (!reused.ok) assert.equal(reused.error, "idempotency_conflict");

    const oversell = await inventory.adjustStockAction({
      warehouseId: wh1, productId, movementType: "adjustment", quantityDelta: "-100",
      reason: "cycle count", idempotencyKey: key("oversell"),
    });
    assert.equal(oversell.ok, false);
    if (!oversell.ok) {
      assert.equal(oversell.error, "insufficient_stock");
      assert.equal(oversell.detail, "available");
    }

    const logs = await inTenant((tx) =>
      tx.execute<{ n: number }>(sql`
        select count(*)::int as n from public.audit_logs
        where action = 'stock.adjusted' and metadata->>'operation_id' = ${first.data.operationId}`)
    );
    assert.equal(logs[0]?.n, 1, "replay must not write a second action-log row");
  });

  it("never oversells under concurrent decrements (snapshot row lock)", async () => {
    await as("ops");
    // Warm the pool incrementally: this test measures row locking, not a burst of 8 fresh TCP
    // connects through Docker Desktop on Windows (which can exceed postgres.js connect_timeout).
    for (let n = 1; n <= 8; n += 1) {
      await Promise.all(Array.from({ length: n }, () => inTenant((tx) => tx.execute(sql`select pg_sleep(0.05)`))));
    }
    // 10 available from the previous test: bring it to 4, then race 8 concurrent -1 adjustments
    // (kept below the 10-connection pool so the test measures locking, not pool exhaustion).
    const prep = await inventory.adjustStockAction({
      warehouseId: wh1, productId, movementType: "adjustment", quantityDelta: "-6",
      reason: "race prep", idempotencyKey: key("race-prep"),
    });
    assert.equal(prep.ok, true, JSON.stringify(prep));
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        inventory.adjustStockAction({
          warehouseId: wh1, productId, movementType: "adjustment", quantityDelta: "-1",
          reason: `race ${i}`, idempotencyKey: key(`race${i}`),
        })
      )
    );
    const ok = results.filter((r) => r.ok).length;
    const short = results.filter((r) => !r.ok && r.error === "insufficient_stock").length;
    assert.equal(ok, 4, JSON.stringify(results.filter((r) => !r.ok)));
    assert.equal(short, 4);
    const parity = await inTenant((tx) =>
      tx.execute<{ snapshot: string; ledger: string }>(sql`
        select
          (select available::text from public.stock_balances
            where product_id = ${productId} and warehouse_id = ${wh1}) as snapshot,
          (select sum(quantity_delta)::numeric(14,4)::text from public.stock_ledger
            where product_id = ${productId} and warehouse_id = ${wh1} and bucket = 'available') as ledger`)
    );
    assert.equal(parity[0]?.snapshot, "0.0000");
    assert.equal(parity[0]?.ledger, "0.0000");
  });

  it("dispatches and receives a transfer through in_transit", async () => {
    await as("ops");
    const restock = await inventory.adjustStockAction({
      warehouseId: wh1, productId, movementType: "receipt", quantityDelta: "6", idempotencyKey: key("restock"),
    });
    assert.equal(restock.ok, true);
    const dispatch = await inventory.dispatchTransferAction({
      fromWarehouseId: wh1, toWarehouseId: wh2, productId, quantity: "4", idempotencyKey: key("xfer"),
    });
    assert.equal(dispatch.ok, true, JSON.stringify(dispatch));
    if (!dispatch.ok || !dispatch.data.transferId) return;
    const transferId = dispatch.data.transferId;

    const mid = await queries.getProductDetail(productId);
    const dest = mid?.stockByWarehouse.find((s) => s.warehouseId === wh2);
    assert.equal(dest?.inTransit, "4.0000");

    const recv = await inventory.receiveTransferAction({ transferId, damagedQuantity: "1", idempotencyKey: key("recv") });
    assert.equal(recv.ok, true, JSON.stringify(recv));
    const twice = await inventory.receiveTransferAction({ transferId, idempotencyKey: key("recv2") });
    assert.equal(twice.ok, false);
    if (!twice.ok) assert.equal(twice.error, "transfer_closed");

    const after = await queries.getProductDetail(productId);
    const d = after?.stockByWarehouse.find((s) => s.warehouseId === wh2);
    assert.deepEqual([d?.available, d?.damaged, d?.inTransit], ["3.0000", "1.0000", "0.0000"]);
    const ledger = await queries.listLedgerEntries({ transferId });
    assert.equal(ledger.length, 5);
  });

  it("strips cost for sales_rep / viewer in DTOs and CSV, and blocks their stock edits", async () => {
    await as("admin");
    const staff = await queries.listProducts({ q: `IT-${RUN}-A` });
    const staffRow = staff.rows[0];
    assert.ok(staffRow);
    assert.equal(staffRow.costVisible, true);
    if (staffRow.costVisible) {
      assert.equal(staffRow.costPrice, "120.5000");
      assert.equal(staffRow.marginPct, "75.85");
    }

    await as("sales");
    const rep = await queries.listProducts({ q: `IT-${RUN}-A` });
    const repRow = rep.rows[0];
    assert.ok(repRow);
    assert.equal(repRow.costVisible, false);
    assert.equal("costPrice" in repRow, false);
    assert.equal(JSON.stringify(rep).includes("120.5"), false, "cost must not appear anywhere in the payload");
    const repDetail = await queries.getProductDetail(productId);
    assert.equal(JSON.stringify(repDetail).includes("costPrice"), false);

    const csvRes = await catalogExport.GET(new Request(`http://localhost/catalog/export?q=IT-${RUN}-A`));
    assert.equal(csvRes.status, 200);
    const csv = await csvRes.text();
    assert.equal(csv.split("\r\n")[0]?.includes("cost_price"), false);
    assert.equal(csv.includes("120.5"), false);

    const denied = await inventory.adjustStockAction({
      warehouseId: wh1, productId, movementType: "receipt", quantityDelta: "1", idempotencyKey: key("rep"),
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error, "forbidden");

    // Bypassing the action guard: the RPC itself refuses (role re-read under FOR SHARE).
    await assert.rejects(
      inTenant((tx) =>
        tx.execute(sql`select * from app.rpc_stock_adjust(${wh1}::uuid, ${productId}::uuid, 'available',
          1, 'receipt', null, null, ${key("rep-rpc")})`)
      ),
      (err: unknown) => JSON.stringify(err).includes("42501") || String(err).includes("not permitted")
    );
    await assert.rejects(queries.listLedgerEntries({ productId }), queries.CatalogForbiddenError);

    await as("viewer");
    const stockCsv = await inventoryExport.GET(new Request("http://localhost/inventory/export"));
    assert.equal(stockCsv.status, 200);

    await as("admin");
    const adminCsv = await (await catalogExport.GET(new Request(`http://localhost/catalog/export?q=IT-${RUN}-A`))).text();
    assert.equal(adminCsv.split("\r\n")[0]?.includes("cost_price"), true);
    const exports = await inTenant((tx) =>
      tx.execute<{ n: number }>(sql`
        select count(*)::int as n from public.audit_logs
        where action = 'export.csv' and metadata->>'export' in ('catalog_products', 'stock_levels')
          and created_at > now() - interval '5 minutes'`)
    );
    assert.ok((exports[0]?.n ?? 0) >= 3);
  });

  it("stores product images privately with magic-byte checks and signed URLs", async () => {
    await as("admin");
    const fake = new FormData();
    fake.set("productId", productId);
    fake.set("image", new File([Buffer.from("<svg/>")], "x.png", { type: "image/png" }));
    const rejected = await catalog.uploadProductImageAction(fake);
    assert.equal(rejected.ok, false);

    const fd = new FormData();
    fd.set("productId", productId);
    fd.set("image", new File([PNG_1x1], "anything.jpg", { type: "image/jpeg" }));
    const up = await catalog.uploadProductImageAction(fd);
    assert.equal(up.ok, true, JSON.stringify(up));
    if (!up.ok) return;
    const detail = await queries.getProductDetail(productId);
    const img = detail?.images.find((i) => i.id === up.data.imageId);
    assert.equal(img?.contentType, "image/png");
    assert.match(img?.url ?? "", /\/object\/sign\/product-images\//);

    // Above the old 1 MB framework cap (next.config serverActions.bodySizeLimit), below the 5 MB action cap.
    const big = new FormData();
    big.set("productId", productId);
    big.set("image", new File([Buffer.concat([PNG_1x1, Buffer.alloc(2 * 1024 * 1024)])], "big.png", { type: "image/png" }));
    const bigUp = await catalog.uploadProductImageAction(big);
    assert.equal(bigUp.ok, true, JSON.stringify(bigUp));
    if (bigUp.ok) await catalog.removeProductImageAction({ productId, imageId: bigUp.data.imageId });
    const huge = new FormData();
    huge.set("productId", productId);
    huge.set("image", new File([Buffer.concat([PNG_1x1, Buffer.alloc(6 * 1024 * 1024)])], "huge.png", { type: "image/png" }));
    const hugeUp = await catalog.uploadProductImageAction(huge);
    assert.equal(hugeUp.ok, false);

    const removed = await catalog.removeProductImageAction({ productId, imageId: up.data.imageId });
    assert.equal(removed.ok, true);
  });

  it("refuses to delete a stocked SKU and maps the reason", async () => {
    await as("admin");
    const res = await catalog.deleteProductAction({ productId, expectedUpdatedAt: await versionOf(productId) });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error, "product_in_use");
      assert.equal(res.detail, "stock");
    }
    await as("sales");
    const forbidden = await catalog.deleteProductAction({ productId, expectedUpdatedAt: await versionOf(productId) });
    assert.equal(forbidden.ok, false);
    if (!forbidden.ok) assert.equal(forbidden.error, "forbidden");
  });

  it("validates variants and bundles at the action boundary and in Postgres", async () => {
    await as("admin");
    const parent = await catalog.createProductAction({ sku: `IT-${RUN}-PAR`, name: "Parent", costPrice: "5", sellingPrice: "9" });
    assert.equal(parent.ok, true, JSON.stringify(parent));
    if (!parent.ok) return;
    const child = await catalog.createProductAction({
      sku: `IT-${RUN}-CH1`, name: "Child", variantOf: parent.data.productId, variantAttributes: { size: "M" },
    });
    assert.equal(child.ok, true, JSON.stringify(child));
    if (!child.ok) return;

    // Variants are one level deep (trigger rule, mapped to invalid_input).
    const grandchild = await catalog.createProductAction({
      sku: `IT-${RUN}-CH2`, name: "Grandchild", variantOf: child.data.productId,
    });
    assert.equal(grandchild.ok, false);
    if (!grandchild.ok) assert.equal(grandchild.error, "invalid_input");

    // A parent with live variants cannot be deleted.
    const delParent = await catalog.deleteProductAction({ productId: parent.data.productId, expectedUpdatedAt: await versionOf(parent.data.productId) });
    assert.equal(delParent.ok, false);
    if (!delParent.ok) assert.deepEqual([delParent.error, delParent.detail], ["product_in_use", "variants"]);

    // Bundles: needs components (Zod), no duplicates (Zod), no bundle components (DB), no foreign ids.
    const empty = await catalog.createProductAction({ sku: `IT-${RUN}-K0`, name: "Empty kit", isBundle: true, trackInventory: false });
    assert.equal(empty.ok, false);
    const kit = await catalog.createProductAction({
      sku: `IT-${RUN}-KIT`, name: "Kit", isBundle: true, trackInventory: false,
      bundleItems: [{ componentProductId: child.data.productId, quantity: "2" }],
    });
    assert.equal(kit.ok, true, JSON.stringify(kit));
    if (!kit.ok) return;
    const dupe = await catalog.createProductAction({
      sku: `IT-${RUN}-KD`, name: "Dupe kit", isBundle: true, trackInventory: false,
      bundleItems: [
        { componentProductId: child.data.productId, quantity: "1" },
        { componentProductId: child.data.productId, quantity: "1" },
      ],
    });
    assert.equal(dupe.ok, false);
    const nested = await catalog.setBundleItemsAction({
      bundleProductId: kit.data.productId, items: [{ componentProductId: kit.data.productId, quantity: "1" }],
    });
    assert.equal(nested.ok, false, "a bundle cannot contain itself");
    const foreign = await catalog.setBundleItemsAction({
      bundleProductId: kit.data.productId, items: [{ componentProductId: randomUUID(), quantity: "1" }],
    });
    assert.equal(foreign.ok, false);
    if (!foreign.ok) assert.equal(foreign.error, "not_found");
    // The kit is unchanged by the two failed attempts (rolled back, no action-log row).
    const items = await inTenant((tx) =>
      tx.execute<{ n: number; logs: number }>(sql`
        select (select count(*)::int from public.product_bundle_items where bundle_product_id = ${kit.data.productId}::uuid) as n,
               (select count(*)::int from public.audit_logs where action = 'catalog.bundle_updated'
                  and entity_id = ${kit.data.productId}) as logs`)
    );
    assert.deepEqual([items[0]?.n, items[0]?.logs], [1, 0]);

    // A bundle can never hold stock.
    const stockKit = await inventory.adjustStockAction({
      warehouseId: wh1, productId: kit.data.productId, movementType: "receipt", quantityDelta: "1", idempotencyKey: key("kit"),
    });
    assert.equal(stockKit.ok, false);
    if (!stockKit.ok) assert.equal(stockKit.error, "not_stockable");
    // A component of a live bundle cannot be deleted.
    const delComp = await catalog.deleteProductAction({ productId: child.data.productId, expectedUpdatedAt: await versionOf(child.data.productId) });
    assert.equal(delComp.ok, false);
    if (!delComp.ok) assert.deepEqual([delComp.error, delComp.detail], ["product_in_use", "bundle_component"]);
  });

  it("writes the action-log row in the same transaction (rolled back with a failed write)", async () => {
    await as("admin");
    const sku = `IT-${RUN}-LOG`;
    const ok = await catalog.createProductAction({ sku, name: "Log probe" });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    // Duplicate SKU fails inside the transaction: no second product and no second log row.
    const dup = await catalog.createProductAction({ sku, name: "Log probe 2" });
    assert.equal(dup.ok, false);
    const rows = await inTenant((tx) =>
      tx.execute<{ products: number; logs: number }>(sql`
        select (select count(*)::int from public.products where sku = ${sku} and deleted_at is null) as products,
               (select count(*)::int from public.audit_logs
                  where action = 'catalog.product_created' and summary = ${`Product created: ${sku}`}) as logs`)
    );
    assert.deepEqual([rows[0]?.products, rows[0]?.logs], [1, 1]);
  });

  it("keeps every stock snapshot row equal to its ledger sum (Tenant #1)", async () => {
    await as("admin");
    const bad = await inTenant((tx) =>
      tx.execute<{ n: number }>(sql`
        select count(*)::int as n from public.stock_balances b
        left join (
          select tenant_id, warehouse_id, product_id,
            sum(quantity_delta) filter (where bucket = 'available') as available,
            sum(quantity_delta) filter (where bucket = 'reserved') as reserved,
            sum(quantity_delta) filter (where bucket = 'damaged') as damaged,
            sum(quantity_delta) filter (where bucket = 'in_transit') as in_transit
          from public.stock_ledger group by 1, 2, 3
        ) l using (tenant_id, warehouse_id, product_id)
        where b.available <> coalesce(l.available, 0) or b.reserved <> coalesce(l.reserved, 0)
           or b.damaged <> coalesce(l.damaged, 0) or b.in_transit <> coalesce(l.in_transit, 0)`)
    );
    assert.equal(bad[0]?.n, 0);
  });
});

describe("phase 3 plan quotas under concurrency", () => {
  const url = process.env.MIGRATION_DATABASE_URL;
  const admin = url ? postgres(url, { max: 1, prepare: false, onnotice: () => {} }) : null;
  const email = `quota-${RUN.toLowerCase()}@example.test`;
  const password = `Q-${randomUUID()}`;
  const tenantId = randomUUID();

  before(async () => {
    assert.ok(admin, "MIGRATION_DATABASE_URL (local) is required");
    await createAuthUser(email, password);
    const planId = randomUUID();
    await admin`insert into public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats)
      values (${planId}, ${`q-${RUN}`}, 'Quota test', false, 3, 2, 5)`;
    await admin`insert into public.tenants (id, slug, name, country_code) values (${tenantId}, ${`quota-${RUN.toLowerCase()}`}, 'Quota Co', 'IN')`;
    await admin`insert into public.subscriptions (tenant_id, plan_id, status) values (${tenantId}, ${planId}, 'active')`;
    await admin`insert into public.tenant_memberships (tenant_id, user_id, role)
      select ${tenantId}, pu.id, 'tenant_admin' from public.users pu where pu.email = ${email}`;
    requestState.jar = await signInJar(email, password);
    await connectAuthenticator(requestState.jar, email);
  });

  after(async () => {
    // The throw-away tenant / user stay (a workspace must keep its last admin; audit rows are
    // immutable) and are wiped by the next `npm run test:db` reset.
    await admin?.end();
  });

  it("admits exactly the quota under 6 concurrent SKU creates, then refuses with quota_exceeded", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => catalog.createProductAction({ sku: `QS-${RUN}-${i}`, name: `Quota SKU ${i}` }))
    );
    assert.equal(results.filter((r) => r.ok).length, 3, JSON.stringify(results.filter((r) => !r.ok)));
    for (const r of results) if (!r.ok) assert.equal(r.error, "quota_exceeded");
    const [{ n }] = await admin!`select count(*)::int as n from public.products where tenant_id = ${tenantId} and deleted_at is null`;
    assert.equal(n, 3);
  });

  it("admits exactly the quota under 5 concurrent warehouse creates", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => catalog.createWarehouseAction({ code: `QW-${i}`, name: `Quota WH ${i}` }))
    );
    assert.equal(results.filter((r) => r.ok).length, 2, JSON.stringify(results.filter((r) => !r.ok)));
    for (const r of results) if (!r.ok) assert.equal(r.error, "quota_exceeded");
    const [{ n }] = await admin!`select count(*)::int as n from public.warehouses where tenant_id = ${tenantId}`;
    assert.equal(n, 2);
  });
});
