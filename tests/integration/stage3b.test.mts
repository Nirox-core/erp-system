/**
 * Integration: Stage 3B backend with real Supabase sessions, withTenant() transactions and server actions:
 *   CSV preview -> commit -> first-expiry batches, duplicates, replays; combined pick list and PDF without money;
 *   packing scan that accepts only the reserved batches. Mutates the local database only (`npm run test:db` resets it).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.94" }) },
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

const { getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const inv = await import("@/lib/inventory/queries");
const orders = await import("@/app/(dashboard)/orders/actions");
const imports = await import("@/app/(dashboard)/orders/import-actions");
const sampleRoute = await import("@/app/(dashboard)/orders/import/sample/route");
const lists = await import("@/app/(dashboard)/logistics/pick-lists/actions");
const listPdf = await import("@/app/(dashboard)/logistics/pick-lists/[pickListId]/pdf/route");
const invoices = await import("@/app/(dashboard)/invoices/actions");
const logistics = await import("@/app/(dashboard)/logistics/actions");
const packing = await import("@/app/(dashboard)/logistics/packing/actions");
const pickQueries = await import("@/lib/logistics/pick-lists");
const { applyPackingScan, packingRemaining, packingScans } = await import("@/lib/logistics/packing-scan");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
const jars = new Map<string, CookieJar>();
let creds: Map<string, { email: string; password: string }>;

async function as(who: string): Promise<void> {
  let jar = jars.get(who);
  if (!jar) {
    const c = creds.get(who);
    assert.ok(c, `dev user ${who}`);
    jar = await signInJar(c.email, c.password);
    jars.set(who, jar);
  }
  requestState.jar = jar;
}
function ok<T>(res: { ok: boolean; data?: T }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.data as T;
}
function denied(res: { ok: boolean; error?: string; detail?: string | null }, error: string, detail?: string): void {
  assert.equal(res.ok, false, "expected a refusal");
  assert.equal(res.error, error, JSON.stringify(res));
  if (detail !== undefined) assert.equal(res.detail, detail, JSON.stringify(res));
}
const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it3b-${label}-${randomUUID()}`;

let today: string;
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
let wh: string;
let milk: string;

/** Serial connects: the Docker port proxy on Windows drops simultaneous cold connects. */
async function warmPool(): Promise<void> {
  const held: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    held.push(getClient()`select pg_sleep(1.5)`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await Promise.all(held);
}


let store: string;
let box: string;

/** "L1:4/0 L2:6/0" = available/reserved per batch, first expiry first. */
async function batchState(): Promise<string> {
  const r = await inv.listProductBatches({ productId: milk, warehouseId: wh, includeEmpty: true });
  return r.batches.map((b) => `${b.batchNumber}:${Number(b.availableQty)}/${Number(b.reservedQty)}`).join(" ");
}
async function audits(action: string, entityId: string): Promise<{ metadata: Record<string, unknown>; text: string }[]> {
  const rows = await owner<{ metadata: Record<string, unknown>; text: string }[]>`select metadata, row_to_json(a)::text as text from public.audit_logs a where action = ${action} and entity_id = ${entityId}`;
  return [...rows];
}
const ordersLike = async (prefix: string) => (await owner<{ n: number }[]>`select count(*)::int as n from public.orders where store_order_ref like ${prefix + "%"} or external_order_id like ${prefix + "%"}`)[0].n;
async function move(orderId: string, toStatus: "packed" | "shipped" | "cancelled") {
  const [o] = await owner<{ updated_at: string }[]>`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at from public.orders where id = ${orderId}`;
  return orders.transitionOrderAction({ orderId, toStatus, expectedUpdatedAt: o.updated_at, reason: "test", idempotencyKey: key("move") });
}
const GENERIC = "order_ref,order_date,customer_name,customer_phone,shipping_address,city,state,postal_code,payment_type,sku,quantity,unit_price,discount";
function upload(preset: "generic" | "flipkart" | "amazon", text: string, extra: Record<string, string> = {}): FormData {
  const fd = new FormData();
  fd.set("file", new File([text], "orders.csv", { type: "text/csv" }));
  fd.set("preset", preset);
  fd.set("warehouseId", wh);
  if (preset === "generic") fd.set("manualStoreId", store);
  fd.set("confirmOnImport", "true");
  for (const [k, v] of Object.entries(extra)) fd.set(k, v);
  return fd;
}
const row = (ref: string, sku: string, quantity: string, name = "Csv Buyer Secret") => `${ref},${today},${name},+91 98000 00000,12 Hidden Lane,Pune,Maharashtra,411001,prepaid,${sku}-${RUN},${quantity},118,0`;
/** Every key of a DTO, to prove that no money field reaches the warehouse. */
const keysOf = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(keysOf) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : []);
const noMoney = (v: unknown) => assert.deepEqual(keysOf(v).filter((k) => /price|cost|total(?!Qty)|margin|currency|discount|tax/i.test(k)), []);

before(async () => {
  await warmPool();
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  [{ today }] = await owner<{ today: string }[]>`select app.tenant_today(${TENANT_ONE}::uuid)::text as today`;
  [{ id: wh }] = await owner<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at limit 1`;
  [{ id: store }] = await owner<{ id: string }[]>`insert into public.manual_stores (tenant_id, name) values (${TENANT_ONE}, ${"Upload shop " + RUN}) returning id`;
  await as("ops");
  const product = async (sku: string, extra: object) =>
    ok(await catalog.createProductAction({ sku: `${sku}-${RUN}`, name: `Stage 3B ${sku}`, sellingPrice: "100", costPrice: "41.25", ...extra })).productId;
  milk = await product("UMILK", { trackExpiry: true, expiryWarningDays: 3 });
  box = await product("UBOX", {});
  await product("UGIFT", { isBundle: true, costPrice: null, bundleItems: [{ componentProductId: milk, quantity: 2 }, { componentProductId: box, quantity: 1 }] });
  const batches = [{ batchNumber: "L1", expiryDate: day(10), quantity: "2" }, { batchNumber: "L2", expiryDate: day(40), quantity: "10" }];
  ok(await inventory.adjustStockAction({ warehouseId: wh, productId: milk, movementType: "receipt", quantityDelta: "12", batches, idempotencyKey: key("in") }));
  ok(await inventory.adjustStockAction({ warehouseId: wh, productId: box, movementType: "receipt", quantityDelta: "10", idempotencyKey: key("in") }));
});

after(async () => {
  await owner.end();
  await closeAnonymousPools();
  await getClient().end({ timeout: 5 });
});

describe("Stage 3B: order upload", { concurrency: false }, () => {
  let created: { orderId: string; orderNumber: string; ref: string }[];

  it("sample files download for managers only and pass the real preview", async () => {
    await as("ops");
    for (const preset of ["generic", "flipkart", "amazon"]) {
      const res = await sampleRoute.GET(new Request(`http://localhost/orders/import/sample?preset=${preset}`));
      assert.deepEqual([res.status, res.headers.get("cache-control"), res.headers.get("content-type")], [200, "no-store", "text/csv; charset=utf-8"]);
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf]);
      const preview = ok(await imports.previewOrderImportAction(upload(preset as "generic", new TextDecoder().decode(bytes))));
      assert.deepEqual([preview.orders.map((o) => o.lineCount), [...new Set(preview.errors.map((e) => e.code))]], [[1, 2], ["unknown_sku"]], preset);
    }
    assert.equal((await sampleRoute.GET(new Request("http://localhost/orders/import/sample?preset=x"))).status, 400);
    for (const who of ["warehouse", "sales", "viewer"]) {
      await as(who);
      assert.equal((await sampleRoute.GET(new Request("http://localhost/orders/import/sample"))).status, 403, who);
      denied(await imports.previewOrderImportAction(upload("generic", GENERIC)), "forbidden");
      denied(await imports.commitOrderImportAction(upload("generic", GENERIC, { idempotencyKey: key("no") })), "forbidden");
    }
  });

  it("preview writes nothing; commit creates every order with first-expiry batches; a repeat returns the same orders", async () => {
    await as("ops");
    const text = [GENERIC, row(`U${RUN}-1`, "UMILK", "3"), row(`U${RUN}-2`, "UGIFT", "1"), row(`U${RUN}-2`, "UBOX", "2")].join("\n");
    const preview = ok(await imports.previewOrderImportAction(upload("generic", text)));
    assert.deepEqual([preview.status, preview.errors, preview.summary.orders, preview.summary.readyOrders], ["preview", [], 2, 2]);
    assert.equal(await ordersLike(`U${RUN}`), 0);
    assert.equal(await batchState(), "L1:2/0 L2:10/0");

    const k = key("csv");
    const [a, b] = await Promise.all([1, 2].map(() => imports.commitOrderImportAction(upload("generic", text, { idempotencyKey: k }))));
    const results = [ok(a), ok(b)];
    assert.deepEqual(results.map((r) => r.status).sort(), ["committed", "replayed"], "a double click saves once");
    assert.deepEqual(results[0].created, results[1].created);
    created = results[0].created;
    assert.deepEqual(created.map((o) => o.ref), [`U${RUN}-1`, `U${RUN}-2`]);
    assert.equal(await batchState(), "L1:0/2 L2:7/3");
    assert.equal(ok(await imports.commitOrderImportAction(upload("generic", text, { idempotencyKey: k }))).status, "replayed");
    denied(await imports.commitOrderImportAction(upload("generic", text + "\n", { idempotencyKey: k })), "idempotency_conflict");

    const committed = results.find((r) => r.status === "committed")!;
    const logs = await audits("orders.csv_import", committed.batchId!);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].metadata.order_count, 2);
    assert.ok(!/Secret|Hidden|98000|118/.test(JSON.stringify(logs[0].metadata)), "no buyer data in the log");
    // The totals shown before are the totals saved.
    const saved = await owner<{ t: string }[]>`select sum(grand_total)::numeric(14,2)::text as t from public.orders where id in ${owner(created.map((o) => o.orderId))}`;
    assert.equal(Number(preview.summary.grandTotal), Number(saved[0].t));
  });

  it("the same order numbers, too much stock or a formula reject the whole file", async () => {
    await as("ops");
    const commit = async (...rows: string[]) => ok(await imports.commitOrderImportAction(upload("generic", [GENERIC, ...rows].join("\n"), { idempotencyKey: key("bad") })));
    const dup = await commit(row(`U${RUN}-1`, "UBOX", "1"), row(`V${RUN}-1`, "UBOX", "1"));
    assert.deepEqual([dup.status, dup.errors.map((e) => [e.row, e.code]), dup.orders[0].existingOrder?.id], ["rejected", [[2, "duplicate_order"]], created[0].orderId]);
    const short = await commit(row(`V${RUN}-1`, "UMILK", "5"), row(`V${RUN}-2`, "UGIFT", "2"));
    assert.deepEqual([short.status, short.errors.map((e) => e.row), short.shortages.length], ["rejected", [3], 1]);
    const formula = await commit(row(`V${RUN}-1`, "UBOX", "1", "=HYPERLINK(1)"), row(`V${RUN}-2`, "UBOX", "1"));
    assert.deepEqual([formula.status, formula.errors.map((e) => e.code)], ["rejected", ["formula_injection"]]);
    assert.equal(await ordersLike(`V${RUN}`), 0);
    assert.equal(await batchState(), "L1:0/2 L2:7/3");
    const refusal = async (fd: FormData, field: string) => {
      const r = await imports.commitOrderImportAction(fd);
      assert.ok(!r.ok && r.error === "invalid_input" && r.fieldErrors?.[field], JSON.stringify(r));
    };
    await refusal(upload("generic", GENERIC, { manualStoreId: "", idempotencyKey: key("x") }), "manualStoreId");
    await refusal(upload("generic", "x".repeat(2 * 1024 * 1024 + 1), { idempotencyKey: key("x") }), "file");
    await refusal(upload("generic", GENERIC), "idempotencyKey");
    const foreign = ok(await imports.previewOrderImportAction(upload("flipkart", `Order Id,SKU,Quantity,Selling Price Per Item\nOD${RUN},UBOX-${RUN},1,118`)));
    assert.deepEqual([foreign.errors, foreign.summary.readyOrders], [[], 1]);
  });

  it("two people upload the same marketplace orders: saved once", async () => {
    await as("ops");
    const text = `Order Id,SKU,Quantity,Selling Price Per Item,State\nOD${RUN},UBOX-${RUN},1,118,Maharashtra`;
    const both = await Promise.all([1, 2].map(() => imports.commitOrderImportAction(upload("flipkart", text, { idempotencyKey: key("fk") }))));
    const states = both.map((r) => (r.ok ? r.data.status : r.error)).sort();
    assert.equal(states.filter((s) => s === "committed").length, 1, states.join());
    assert.equal(await ordersLike(`OD${RUN}`), 1);
    const [o] = await owner<{ channel: string; source: string; total: string }[]>`select channel, source, grand_total::float::text as total from public.orders where external_order_id = ${"OD" + RUN}`;
    assert.deepEqual({ ...o }, { channel: "flipkart", source: "manual", total: "118" });
  });

  it("combined pick list: shelf and expiry order, combos as parts, PDF logged, nothing about money", async () => {
    await as("warehouse");
    const input = { warehouseId: wh, orderIds: created.map((o) => o.orderId), idempotencyKey: key("pick") };
    const readyIds = async () => {
      const ready = await pickQueries.listOrdersReadyToPick(wh);
      noMoney(ready);
      assert.ok(ready.orders.length <= 100);
      return ready.orders.map((o) => o.orderId).filter((id) => input.orderIds.includes(id)).sort();
    };
    const [cut] = await owner<{ n: number }[]>`select count(*)::int as n from public.orders where tenant_id = ${TENANT_ONE} and status in ('pending', 'confirmed')`;
    if (cut.n <= 100) assert.deepEqual(await readyIds(), [...input.orderIds].sort());
    const made = ok(await lists.createCombinedPickListAction(input));
    assert.equal(ok(await lists.createCombinedPickListAction(input)).replayed, true);
    const again = await lists.createCombinedPickListAction({ ...input, idempotencyKey: key("pick") });
    denied(again, "pick_list_state", "already_in_pick_list");
    assert.deepEqual((again as { orders?: { orderId: string }[] }).orders?.map((o) => o.orderId).sort(), [...input.orderIds].sort());

    assert.deepEqual(await readyIds(), [], "an order on an open list is not offered again");
    const list = await pickQueries.getCombinedPickList(made.pickListId);
    assert.ok(list);
    assert.deepEqual(list.lines.map((l) => [l.sku, l.batchNumber, l.totalQty, l.orders.length]), [[`UBOX-${RUN}`, null, "3", 1], [`UMILK-${RUN}`, "L1", "2", 1], [`UMILK-${RUN}`, "L2", "3", 2]]);
    noMoney(list);
    assert.ok((await pickQueries.listPickLists({ warehouseId: wh })).rows.some((r) => r.id === made.pickListId && r.orderCount === 2 && r.itemCount === 2 && r.batchCount === 2));
    assert.deepEqual([list.itemCount, list.batchCount], [2, 2]);
    const open = (id: string) => listPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ pickListId: id }) });
    const res = await open(made.pickListId);
    const pdf = Buffer.from(await res.arrayBuffer()).toString("latin1");
    assert.deepEqual([res.status, res.headers.get("content-type")], [200, "application/pdf"]);
    assert.ok(pdf.includes(`UMILK-${RUN}`) && pdf.includes("L1") && !/41\.25|118|Secret/.test(pdf));
    const logs = await audits("document.opened", made.pickListId);
    assert.deepEqual(logs.map((l) => l.metadata.document_type), ["combined_pick_list"]);
    assert.equal((await audits("pick_list.created", made.pickListId)).length, 1);
    assert.equal((await open(randomUUID())).status, 404);
    await as("sales");
    await assert.rejects(pickQueries.listOrdersReadyToPick(wh));
    assert.equal((await open(made.pickListId)).status, 403);
    denied(await lists.createCombinedPickListAction(input), "forbidden");
    await as("warehouse");
    ok(await lists.closePickListAction({ pickListId: made.pickListId, status: "completed" }));
  });

  it("packing scan: wrong batch, wrong count and a skipped scan are refused; the exact reserved batches pack the order", async () => {
    await as("warehouse");
    const { orderId, orderNumber } = created[0];
    denied(await move(orderId, "packed"), "pack_mismatch", "pack_scan_required");
    for (const code of [orderId, orderNumber, `u${RUN}-1`]) assert.equal((await pickQueries.getOrderPackingDetail(code)).order?.orderId, orderId, code);
    const { order } = ok(await packing.findOrderToPackAction(orderNumber));
    assert.ok(order && order.blocked === null);
    noMoney(order);
    const [item] = order.requiredItems;
    assert.deepEqual(item.reservedBatches.map((b) => [b.batchNumber, b.requiredQty]), [["L1", "2"], ["L2", "1"]]);
    const [l1, l2] = item.reservedBatches.map((b) => b.batchId);
    const send = (scans: { productId: string; batchId?: string | null; scannedQty: string }[], k = key("pack")) =>
      packing.completeOrderPackingAction({ orderId, expectedUpdatedAt: order.updatedAt, scans, idempotencyKey: k });
    denied(await send([{ productId: milk, batchId: l2, scannedQty: "3" }]), "pack_mismatch", "over_scanned");
    denied(await send([{ productId: milk, batchId: randomUUID(), scannedQty: "3" }]), "pack_mismatch", "wrong_batch");
    denied(await send([{ productId: milk, scannedQty: "3" }]), "pack_mismatch", "batch_missing");
    denied(await send([{ productId: milk, batchId: l1, scannedQty: "2" }]), "pack_mismatch", "pack_incomplete");
    denied(await send([{ productId: box, scannedQty: "1" }]), "pack_mismatch", "unknown_item");

    let progress = {};
    for (const scan of [{ code: item.sku, batchNumber: "L1", quantity: "2" }, { code: item.sku, batchNumber: "L2" }]) {
      const r = applyPackingScan(order.requiredItems, progress, scan);
      assert.ok(r.ok, JSON.stringify(r));
      progress = r.progress;
    }
    assert.equal(packingRemaining(order.requiredItems, progress).complete, true);
    const k = key("pack");
    const done = await Promise.all([send(packingScans(progress), k), send(packingScans(progress), k)]);
    assert.deepEqual(done.map((r) => ok(r).replayed).sort(), [false, true]);
    const logs = await audits("order.packed_verified", orderId);
    assert.equal(logs.length, 1);
    assert.ok(!/Secret|41\.25/.test(logs[0].text));
    ok(await move(orderId, "shipped"));
    assert.equal(await batchState(), "L1:0/0 L2:7/2");
    await as("sales");
    denied(await packing.findOrderToPackAction(orderNumber), "forbidden");
  });

  it("an expired reserved batch cannot be packed, not even by a manager", async () => {
    const { orderId, orderNumber } = created[1];
    await owner`update public.stock_batches set expiry_date = ${day(-1)}::date where product_id = ${milk} and batch_number = 'L2'`;
    await as("warehouse");
    const { order } = ok(await packing.findOrderToPackAction(orderNumber));
    assert.ok(order);
    assert.equal(order.blocked, "reserved_batch_expired");
    const scans = order.requiredItems.flatMap((i) => (i.trackExpiry ? i.reservedBatches.map((b) => ({ productId: i.productId, batchId: b.batchId, scannedQty: b.requiredQty })) : [{ productId: i.productId, batchId: null, scannedQty: i.requiredQty }]));
    denied(await packing.completeOrderPackingAction({ orderId, expectedUpdatedAt: order.updatedAt, scans, idempotencyKey: key("exp") }), "insufficient_unexpired_stock", "reserved_batch_expired");
    await as("ops");
    denied(await move(orderId, "packed"), "insufficient_unexpired_stock", "reserved_batch_expired");
    const list = ok(await lists.createCombinedPickListAction({ warehouseId: wh, orderIds: [orderId], idempotencyKey: key("pick") }));
    assert.equal((await pickQueries.getCombinedPickList(list.pickListId))?.hasExpiredBatches, true);
    ok(await move(orderId, "cancelled"));
    assert.equal(await batchState(), "L2:9/0 L1:0/0");
  });

  /** One confirmed order for `quantity` milk, uploaded like any other. */
  async function milkOrder(ref: string, quantity: string): Promise<string> {
    await as("ops");
    const r = ok(await imports.commitOrderImportAction(upload("generic", [GENERIC, row(`${ref}${RUN}`, "UMILK", quantity)].join("\n"), { idempotencyKey: key("milk") })));
    assert.equal(r.status, "committed", JSON.stringify(r.errors));
    return r.created[0].orderId;
  }
  async function invoice(orderId: string, documentType: "tax_invoice" | "delivery_challan"): Promise<string> {
    await as("ops");
    return ok(await invoices.issueInvoiceAction({ orderId, documentType, dueDate: null, overrideCredit: false, notes: null, idempotencyKey: key("inv") })).invoiceId;
  }
  async function scanAll(orderId: string) {
    await as("warehouse");
    const { order } = ok(await packing.findOrderToPackAction(orderId));
    assert.ok(order);
    assert.equal(order.blocked, null);
    const scans = order.requiredItems.flatMap((i) => i.reservedBatches.map((b) => ({ productId: i.productId, batchId: b.batchId, scannedQty: b.requiredQty })));
    ok(await packing.completeOrderPackingAction({ orderId, expectedUpdatedAt: order.updatedAt, scans, idempotencyKey: key("pack") }));
    return scans;
  }
  const blockedNow = async (orderId: string) => ok(await packing.findOrderToPackAction(orderId)).order?.blocked;
  async function receive(batchNumber: string, days: number, quantity: string) {
    await as("ops");
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: milk, movementType: "receipt", quantityDelta: quantity, batches: [{ batchNumber, expiryDate: day(days), quantity }], idempotencyKey: key("in") }));
  }

  it("an invoice or challan before packing changes nothing about picking, scanning and the expiry check", async () => {
    await receive("L4", 50, "20");
    for (const type of ["tax_invoice", "delivery_challan"] as const) {
      const orderId = await milkOrder(`I${type.slice(0, 1)}`, "2");
      await invoice(orderId, type);
      await as("warehouse");
      denied(await move(orderId, "packed"), "pack_mismatch", "pack_scan_required");
      denied(await move(orderId, "shipped"), "pack_mismatch", "pack_scan_required");
      const list = ok(await lists.createCombinedPickListAction({ warehouseId: wh, orderIds: [orderId], idempotencyKey: key("pick") }));
      assert.deepEqual((await pickQueries.getCombinedPickList(list.pickListId))?.lines.map((l) => [l.batchNumber, l.totalQty]), [["L4", "2"]]);
      const scans = await scanAll(orderId);
      assert.deepEqual(scans.map((s) => s.scannedQty), ["2"]);
      assert.equal(await blockedNow(orderId), "already_verified");
      ok(await move(orderId, "shipped"));
    }
    // Scanned first, invoiced after: the scan still counts.
    const later = await milkOrder("IL", "1");
    await scanAll(later);
    await invoice(later, "tax_invoice");
    await as("warehouse");
    assert.equal(await blockedNow(later), "already_verified");
    ok(await move(later, "shipped"));
  });

  it("a batch that expires after the invoice stays here; void and reallocate, then it is scanned again", async () => {
    await receive("L5", 30, "2");
    const orderId = await milkOrder("IX", "2");
    const invoiceId = await invoice(orderId, "tax_invoice");
    await owner`update public.stock_batches set expiry_date = ${day(-1)}::date where product_id = ${milk} and batch_number = 'L5'`;
    denied(await move(orderId, "packed"), "insufficient_unexpired_stock", "reserved_batch_expired");
    assert.equal(await blockedNow(orderId), "reserved_batch_expired");
    const [held] = await inv.listOrderBatchAllocations(orderId);
    assert.deepEqual([held.mustReallocate, held.expired], [false, true]);
    ok(await invoices.voidInvoiceAction({ invoiceId, reason: "Batch expired", idempotencyKey: key("void") }));
    const [o] = await owner<{ updated_at: Date }[]>`select updated_at from public.orders where id = ${orderId}`;
    ok(await orders.reallocateOrderBatchesAction({ orderId, expectedUpdatedAt: o.updated_at.toISOString(), idempotencyKey: key("realloc") }));
    await scanAll(orderId);
    assert.deepEqual((await inv.listOrderBatchAllocations(orderId)).filter((a) => Number(a.reservedQty) > 0).map((a) => a.batchNumber), ["L4"]);
  });

  it("batches replaced after the parcel was booked: staff scan again before it leaves; a manager's unscanned parcel may leave", async () => {
    const book = async (orderId: string) =>
      ok(await logistics.createShipmentAction({
        orderId, boxes: [{ weight: "1", length: "10", width: "10", height: "10", contents: [] }], weightUnit: "kg", dimensionUnit: "cm", labelFormat: "thermal_4x6", courierConnectionId: null, serviceCode: null,
        manual: { transporterName: "Local van", lrNumber: null, vehicleNumber: null, freight: null }, ewayBillNumber: null, ewayBillValidUntil: null, idempotencyKey: key("shp"),
      })).shipmentId;
    const pickedUp = (shipmentId: string) => logistics.recordShipmentEventAction({ shipmentId, status: "picked_up", location: null, reasonCode: null, idempotencyKey: key("ev") });
    await receive("L6", 20, "1");
    const orderId = await milkOrder("SH", "1");
    await scanAll(orderId);
    const shipmentId = await book(orderId);
    await owner`update public.stock_batches set expiry_date = ${day(-1)}::date where product_id = ${milk} and batch_number = 'L6'`;
    await as("ops");
    const [o] = await owner<{ updated_at: Date }[]>`select updated_at from public.orders where id = ${orderId}`;
    ok(await orders.reallocateOrderBatchesAction({ orderId, expectedUpdatedAt: o.updated_at.toISOString(), idempotencyKey: key("realloc") }));
    await as("warehouse");
    denied(await pickedUp(shipmentId), "pack_mismatch", "pack_scan_required");
    await scanAll(orderId);
    ok(await pickedUp(shipmentId));

    const unscanned = await milkOrder("SM", "1");
    ok(await move(unscanned, "packed"));
    const direct = await book(unscanned);
    await as("warehouse");
    ok(await pickedUp(direct));
  });

  it("the largest upload, 500 confirmed orders, stays far below the 30 s statement limit", async () => {
    await as("ops");
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: box, movementType: "receipt", quantityDelta: "600", idempotencyKey: key("in") }));
    const text = [GENERIC, ...Array.from({ length: 500 }, (_, i) => row(`B${RUN}-${i}`, "UBOX", "1"))].join("\n");
    const started = performance.now();
    const r = ok(await imports.commitOrderImportAction(upload("generic", text, { idempotencyKey: key("big") })));
    const ms = Math.round(performance.now() - started);
    console.log(`500 orders committed in ${ms} ms`);
    assert.deepEqual([r.status, r.created.length], ["committed", 500]);
    assert.ok(ms < 20_000, `${ms} ms`);
  });
});
