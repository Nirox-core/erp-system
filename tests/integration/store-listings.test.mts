/**
 * Integration: My stores, website stock comparison and manual-store orders. Real Supabase sessions, the real push worker.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.80" }) },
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
const TENANT_TWO = "b0000000-0000-4000-8000-000000000002";
const RUN = Date.now().toString(36).toUpperCase();

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for setup and for looking at rows; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 2, prepare: false });

const stores = await import("@/app/(dashboard)/integrations/store-actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const ordersCsv = await import("@/app/(dashboard)/orders/export/route");
const { getOrder, listOrders, listStoreSales } = await import("@/lib/orders/queries");
const { orderCreateSchema } = await import("@/lib/orders/schemas");
const { exportProductsCsv, listProducts, listWarehouses } = await import("@/lib/catalog/queries");
const { productListFiltersSchema } = await import("@/lib/catalog/schemas");
const { listChannelConnections } = await import("@/lib/marketplace/queries");
const { listManualStores, listProductStores } = await import("@/lib/marketplace/store-queries");
const { computePushQuantity } = await import("@/lib/marketplace/stock-math");
const { closeAnonymousPools, withTenant } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Result<T> = { ok: true; data: T } | { ok: false; error: string; detail?: string | null };
const jars = new Map<string, typeof requestState.jar>();
const as = (user: string) => {
  requestState.jar = jars.get(user)!;
};
const key = (label: string) => `it-sl-${label}-${randomUUID()}`;
function ok<T>(r: Result<T>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.data;
}
const done = (r: { ok: boolean }) => assert.ok(r.ok, JSON.stringify(r));
const refused = (r: { ok: boolean; error?: string; detail?: string | null }, error: string, detail?: string) => {
  assert.ok(!r.ok, "expected a refusal");
  assert.equal(r.error, error, JSON.stringify(r));
  if (detail) assert.equal(r.detail, detail);
};

let wh: string;
let storeA: string;
let storeB: string;
let foreignStore: string;
const products = new Map<string, string>();
const pid = (label: string) => products.get(label)!;
const sku = (label: string) => `SL-${RUN}-${label}`;

const stock = async (label: string, quantity: string) =>
  ok(
    await inventory.adjustStockAction({
      warehouseId: wh, productId: pid(label), bucket: "available", movementType: "receipt", quantityDelta: quantity, idempotencyKey: key("stk"),
    })
  );
const row = async (label: string, ref: string) => {
  const found = (await listProductStores(pid(label))).stores.find((s) => s.store.ref === ref);
  assert.ok(found, `${label} has ${ref}`);
  return found;
};
/** Saves what the Channels tab would, with the version it shows. */
const save = async (label: string, ref: string, websiteQty: number | null, extra: Record<string, unknown> = {}) =>
  stores.saveStoreListingAction({
    productId: pid(label), store: ref, listed: true, itemUrl: null, websiteQty, expectedUpdatedAt: (await row(label, ref)).updatedAt, ...extra,
  });
const skus = async (filters: Record<string, unknown>) =>
  (await listProducts(productListFiltersSchema.parse({ q: `SL-${RUN}`, pageSize: 100, ...filters }))).rows.map((r) => r.sku.replace(`SL-${RUN}-`, "")).sort();
const orderInput = (label: string, extra: Record<string, unknown> = {}) =>
  ({
    channel: "manual", warehouseId: wh, b2bAccountId: null, paymentType: "prepaid", currency: "INR", taxProfileId: null, placeOfSupply: "27",
    customer: { name: `Store ${RUN}`, phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {}, slaDueAt: null, reverseCharge: false,
    notes: null, confirm: true, idempotencyKey: key("ord"),
    lines: [{ productId: pid(label), quantity: "1", unitPrice: "100", description: null, hsnSac: null, taxCode: null }],
    ...extra,
  }) as unknown as Parameters<typeof orders.createOrderAction>[0];

describe("my stores, website stock and store orders (real sessions, real DB)", () => {
  before(async () => {
    for (const u of await devUsers.seedDevUsers()) if (u.key !== "newbie") jars.set(u.key, await signInJar(u.email, u.password));
    as("ops");
    wh = (await listWarehouses())[0]!.id;
    const add = async (label: string, extra: Record<string, unknown> = {}) => {
      const [p] = await owner<{ id: string }[]>`
        insert into public.products ${owner({ tenant_id: TENANT_ONE, sku: sku(label), name: `Store item ${label}`, selling_price: 100, hsn_sac: "6109", ...extra })} returning id`;
      products.set(label, p!.id);
    };
    await add("PARENT");
    await add("RED", { variant_of: pid("PARENT") });
    await add("BLUE", { variant_of: pid("PARENT") });
    await add("SOLO");
    await add("PART");
    await add("LIVE", { brand: "Acme" });
    await add("COMBO", { is_bundle: true, track_inventory: false });
    await owner`
      insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
      values (${TENANT_ONE}, ${pid("COMBO")}, ${pid("PART")}, 2)`;
    const [f] = await owner<{ id: string }[]>`insert into public.manual_stores (tenant_id, name) values (${TENANT_TWO}, ${`Foreign ${RUN}`}) returning id`;
    foreignStore = f!.id;
    storeA = ok(await stores.createManualStoreAction({ name: `Site A ${RUN}`, url: "https://a.example/shop" })).storeId;
    storeB = ok(await stores.createManualStoreAction({ name: `Site B ${RUN}`, url: "" })).storeId;
  });
  after(async () => {
    await owner`delete from public.manual_stores where id = ${foreignStore}`;
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
    await owner.end();
  });

  it("manual stores: unique name, https only, stale edits, roles and other tenants", async () => {
    as("ops");
    refused(await stores.createManualStoreAction({ name: `site a ${RUN}`, url: null }), "duplicate");
    refused(await stores.createManualStoreAction({ name: "Bad link", url: "http://a.example" }), "invalid_input");
    const mine = (await listManualStores()).find((s) => s.id === storeA)!;
    done(await stores.updateManualStoreAction({ storeId: storeA, name: `Site A ${RUN}`, url: "https://a.example", expectedUpdatedAt: mine.updatedAt }));
    refused(await stores.updateManualStoreAction({ storeId: storeA, name: "Old tab", url: null, expectedUpdatedAt: mine.updatedAt }), "stale");

    assert.ok(!(await listManualStores()).some((s) => s.id === foreignStore));
    const now = new Date().toISOString();
    refused(await stores.updateManualStoreAction({ storeId: foreignStore, name: "Mine now", url: null, expectedUpdatedAt: now }), "not_found");
    refused(await stores.setStoreListedAction({ store: `manual:${foreignStore}`, listed: true, productIds: [pid("SOLO")] }), "not_found");
    const crossTenantOrder = await orders.createOrderAction(orderInput("SOLO", { manualStoreId: foreignStore, storeOrderRef: "X-1", confirm: false }));
    assert.equal(crossTenantOrder.ok, false);

    for (const user of ["viewer", "warehouse", "sales"]) {
      as(user);
      refused(await stores.createManualStoreAction({ name: `By ${user}`, url: null }), "forbidden");
      refused(await stores.setStoreListedAction({ store: `manual:${storeA}`, listed: true, productIds: [pid("SOLO")] }), "forbidden");
    }
    const [n] = await owner<{ n: number }[]>`
      select count(*)::int as n from public.audit_logs where entity_id = ${storeA} and tenant_id = ${TENANT_ONE}`;
    assert.equal(n!.n, 2, "created + updated; refused calls log no change");
  });

  it("scenario 3: ticking one variant leaves the others; filters agree; all variants only on request", async () => {
    as("ops");
    const ref = `manual:${storeA}`;
    done(await save("RED", ref, null));
    assert.deepEqual(await skus({ store: ref, listing: "listed" }), ["RED"]);
    assert.ok((await skus({ store: ref, listing: "unlisted" })).includes("BLUE"));
    assert.deepEqual(await skus({ store: `manual:${storeB}`, listing: "listed" }), []);
    const nowhere = await skus({ listing: "nowhere" });
    assert.ok(nowhere.includes("BLUE") && !nowhere.includes("RED"));

    assert.equal(ok(await stores.setStoreListedAction({ store: ref, listed: true, productIds: [pid("SOLO"), pid("RED")] })).changed, 1, "RED was ticked already");
    assert.deepEqual(await skus({ store: ref, listing: "listed" }), ["RED", "SOLO"]);
    assert.equal(ok(await stores.setStoreListedAction({ store: ref, listed: true, productIds: [pid("RED")], includeVariants: true })).changed, 2);
    assert.deepEqual(await skus({ store: ref, listing: "listed" }), ["BLUE", "PARENT", "RED", "SOLO"]);

    // Unticking a row that has a quantity must work, and ticking it again must not bring an old quantity back as checked.
    done(await save("BLUE", ref, 4));
    assert.equal(ok(await stores.setStoreListedAction({ store: ref, listed: false, productIds: [pid("BLUE"), pid("PARENT")] })).changed, 2);
    assert.equal((await row("BLUE", ref)).status, null);
    ok(await stores.setStoreListedAction({ store: ref, listed: true, productIds: [pid("BLUE")] }));
    assert.equal((await row("BLUE", ref)).status, "not_checked");
  });

  it("scenario 4: 10 on the website with 6 available is too many; adding stock clears it; a stale save is refused", async () => {
    as("ops");
    const ref = `manual:${storeA}`;
    await stock("SOLO", "6");
    const old = (await row("SOLO", ref)).updatedAt;
    done(await save("SOLO", ref, 10, { itemUrl: "https://a.example/solo" }));
    const r = await row("SOLO", ref);
    assert.deepEqual([r.status, r.available, r.websiteQty], ["too_many", 6, 10]);
    assert.ok(r.lastCheckedAt);
    assert.deepEqual(await skus({ store: ref, stockAttention: "true" }), ["SOLO"]);
    refused(await save("SOLO", ref, 1, { expectedUpdatedAt: old }), "stale");

    const csv = (await exportProductsCsv(productListFiltersSchema.parse({ q: sku("SOLO") }))).csv;
    assert.match(csv.split(/\r?\n/)[0]!, /listed_on.*website_quantities.*stock_needs_attention/);
    assert.ok(csv.includes(`Site A ${RUN}: 10`));

    await stock("SOLO", "4");
    assert.equal((await row("SOLO", ref)).status, "ok");
    assert.deepEqual(await skus({ store: ref, stockAttention: "true" }), []);
  });

  it("a combo is compared with its shared parts", async () => {
    as("ops");
    await stock("PART", "7");
    done(await save("COMBO", `manual:${storeB}`, 4));
    const r = await row("COMBO", `manual:${storeB}`);
    assert.deepEqual([r.available, r.status], [3, "too_many"]);
  });

  it("scenario 5: store order reserves stock, is found, and its number is unique per store until cancelled", async () => {
    as("ops");
    const make = (store: string | null, ref: string | null, label = "SOLO") => orders.createOrderAction(orderInput(label, { manualStoreId: store, storeOrderRef: ref }));
    for (const [store, ref] of [[storeA, null], [storeA, "  "], [null, "W-1"]] as const) {
      assert.equal(orderCreateSchema.safeParse(orderInput("SOLO", { manualStoreId: store, storeOrderRef: ref })).success, false);
      refused(await make(store, ref), "invalid_input");
    }
    const first = ok(await make(storeA, ` Web-${RUN} `));
    const o = (await getOrder(first.orderId))!;
    assert.deepEqual(o.store, { id: storeA, name: `Site A ${RUN}`, orderRef: `Web-${RUN}` });
    assert.equal((await row("SOLO", `manual:${storeA}`)).available, 9, "reserved units are not available");
    assert.deepEqual(o.oversoldStores.map((s) => [s.store, s.sku, s.websiteQty, Number(s.available)]), [[`Site A ${RUN}`, sku("SOLO"), 10, 9]]);

    const taken = await make(storeA, `WEB-${RUN}`);
    refused(taken, "duplicate");
    assert.ok(!taken.ok);
    assert.deepEqual(taken.existingOrder, { id: first.orderId, number: o.orderNumber });
    for (const user of ["sales", "viewer", "warehouse"]) {
      as(user);
      refused(await make(storeA, `WEB-${RUN}`), "forbidden");
    }
    as("ops");
    const other = ok(await make(storeB, `WEB-${RUN}`));

    const ids = async (f: Record<string, unknown>) => (await listOrders({ page: 1, pageSize: 100, ...f })).rows.map((r) => r.id);
    assert.deepEqual(await ids({ store: storeA }), [first.orderId]);
    assert.deepEqual((await ids({ q: `web-${RUN}`.toLowerCase() })).sort(), [first.orderId, other.orderId].sort());

    // Two people entering the same website order at once: one wins.
    const race = await Promise.all([make(storeA, `RACE-${RUN}`), make(storeA, `RACE-${RUN}`)]);
    assert.equal(race.filter((r) => r.ok).length, 1);

    ok(await orders.transitionOrderAction({ orderId: first.orderId, toStatus: "cancelled", expectedUpdatedAt: (await getOrder(first.orderId))!.updatedAt, reason: "Typed twice", idempotencyKey: key("cancel") } as Parameters<typeof orders.transitionOrderAction>[0]));
    const again = ok(await make(storeA, `Web-${RUN}`));
    assert.notEqual(again.orderId, first.orderId);

    // Selling the part names the site that lists the combo.
    const part = ok(await make(null, null, "PART"));
    assert.ok((await getOrder(part.orderId))!.oversoldStores.some((s) => s.sku === sku("COMBO")));

    const sales = (await listStoreSales({ page: 1, pageSize: 50 })).find((s) => s.storeId === storeA)!;
    assert.equal(sales.orders, 2, "the cancelled order is not counted");

    const get = (user: string, query: string) => {
      as(user);
      return ordersCsv.GET(new Request(`http://localhost/orders/export?${query}`));
    };
    const csv = await get("ops", `store=${storeA}`);
    assert.equal(csv.status, 200);
    const body = await csv.text();
    assert.ok(body.includes(`Site A ${RUN}`) && body.includes(`Web-${RUN}`) && !body.includes(`Site B ${RUN}`));
    assert.equal((await get("ops", "store=nope")).status, 400);
    for (const user of ["sales", "viewer", "warehouse"]) assert.equal((await get(user, "")).status, 403, user);
  });

  it("an archived store takes nothing new but stays on past orders, filters and totals", async () => {
    as("ops");
    const before = (await listManualStores()).find((s) => s.id === storeB)!;
    done(await stores.archiveManualStoreAction({ storeId: storeB, archived: true, expectedUpdatedAt: before.updatedAt }));
    refused(await orders.createOrderAction(orderInput("SOLO", { manualStoreId: storeB, storeOrderRef: "LATE-1" })), "document_state", "store_archived");
    refused(await stores.setStoreListedAction({ store: `manual:${storeB}`, listed: true, productIds: [pid("SOLO")] }), "document_state", "store_archived");
    const past = (await listOrders({ store: storeB, page: 1, pageSize: 10 })).rows;
    assert.equal(past[0]?.store?.name, `Site B ${RUN}`);
    assert.ok((await listStoreSales({ page: 1, pageSize: 50 })).some((s) => s.storeId === storeB && s.archived));
    assert.ok(!(await skus({ stockAttention: "true" })).includes("COMBO"));
    const archived = (await listManualStores()).find((s) => s.id === storeB)!;
    assert.equal(archived.archived, true);
    done(await stores.archiveManualStoreAction({ storeId: storeB, archived: false, expectedUpdatedAt: archived.updatedAt }));
    assert.ok((await skus({ stockAttention: "true" })).includes("COMBO"));
  });

  it("connected channel: SQL, computePushQuantity and the quantity the worker sent all agree", async () => {
    as("admin");
    const c = (await listChannelConnections()).find((x) => x.connectorId === "amazon_in" && x.mode === "sandbox");
    const connectionId =
      c?.id ?? ok(await integrations.createChannelConnectionAction({ connectorId: "amazon_in", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] })).connectionId;
    await stock("LIVE", "10.5");
    const draft = ok(
      await integrations.saveListingDraftAction({
        connectionId, productId: pid("LIVE"), externalSku: sku("LIVE"), title: "Live tee", sellingPrice: "399", mrp: "499", currency: "INR", bufferStock: 2,
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    );
    const ref = `channel:${connectionId}`;
    assert.ok((await skus({ listing: "nowhere" })).includes("LIVE"), "a draft is not a listing");
    ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: key("pub") }));
    ok(await integrations.runSandboxSyncAction());
    await stock("LIVE", "3");
    const mid = await row("LIVE", ref);
    assert.equal(mid.sync?.toSendQty, 11, "floor(13.5) - 2");
    assert.equal(mid.status, mid.sync?.lastSentQty === 11 ? "ok" : "mismatch");
    ok(await integrations.runSandboxSyncAction());
    const r = await row("LIVE", ref);
    assert.deepEqual([r.sync?.lastSentQty, r.sync?.toSendQty, r.status, r.listed], [11, 11, "ok", false], "live sync is separate from the hand tick");
    assert.deepEqual(await skus({ store: ref, listing: "listed" }), ["LIVE"]);
    const wizard = ok(await stores.getPublishStockAction({ productId: pid("LIVE") })).connections[connectionId]!;
    assert.deepEqual([Number(wizard.units), wizard.bufferStock, wizard.lastSentQty], [13.5, 2, 11]);

    await owner`update public.channel_listings set last_pushed_qty = 5 where id = ${draft.listingId}`;
    assert.equal((await row("LIVE", ref)).status, "mismatch");
    assert.ok((await skus({ store: ref, stockAttention: "true" })).includes("LIVE"));

    // Every listed SKU of the tenant, whatever other suites left behind: the SQL status is the screen's status.
    const { sql } = await import("drizzle-orm");
    const rows = await withTenant((tx) =>
      tx.execute<{ product_id: string; manual_store_id: string | null; channel_connection_id: string | null; status: string; expected_qty: number | null }>(
        sql`select product_id, manual_store_id, channel_connection_id, status, expected_qty from app.store_stock(null)`
      )
    );
    assert.ok(rows.length >= 5);
    const ours = new Set(products.values());
    const sample = [...rows.filter((x) => ours.has(x.product_id)), ...rows.filter((x) => !ours.has(x.product_id)).slice(0, 40)];
    for (const x of sample) {
      const dto = (await listProductStores(x.product_id)).stores.find((s) => s.store.ref === (x.manual_store_id ? `manual:${x.manual_store_id}` : `channel:${x.channel_connection_id}`));
      assert.deepEqual([dto?.status, dto?.sync?.status === "live" ? dto.sync.toSendQty : null], [x.status, x.expected_qty], JSON.stringify(x));
    }
    for (const [units, buffer, cap] of [["0", 0, null], ["7.9", 2, null], ["3", 5, null], ["-4", 0, null], ["50", 5, 20], [null, 0, 9], [null, 0, null], ["2000000", 0, null]] as const) {
      const [q] = await owner<{ q: number | null }[]>`select app.push_quantity(${units}::numeric, ${buffer}, ${cap}) as q`;
      assert.equal(q!.q, computePushQuantity(units === null ? { kind: "untracked" } : { kind: "simple", available: units }, buffer, cap), `${units}/${buffer}/${cap}`);
    }
  });
});
