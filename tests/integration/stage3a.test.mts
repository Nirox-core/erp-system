/**
 * Integration: Stage 3A backend with real Supabase sessions, withTenant() transactions and server actions:
 *   goods receipt with batches -> FEFO order / POS -> cancel restores the exact batch; expired stock refused;
 *   buying list -> draft purchase order; cost-blind stock count -> manager approval; expiry alerts through the worker.
 * Mutates the local database only (`npm run test:db` resets it).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.93" }) },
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
const { runNotificationWorker } = await import("@/lib/notifications/worker");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const catalogQueries = await import("@/lib/catalog/queries");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const counts = await import("@/app/(dashboard)/inventory/counts/actions");
const inv = await import("@/lib/inventory/queries");
const orders = await import("@/app/(dashboard)/orders/actions");
const pos = await import("@/app/(dashboard)/pos/actions");
const procurement = await import("@/app/(dashboard)/procurement/actions");
const logistics = await import("@/app/(dashboard)/logistics/actions");
const pq = await import("@/lib/procurement/queries");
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
const key = (label: string) => `it3a-${label}-${randomUUID()}`;
const forbidden = (err: unknown) => err instanceof catalogQueries.CatalogForbiddenError;

let today: string;
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
let wh: string;
let milk: string;
let gift: string;
let made: string;
let supplierId: string;

/** "L1:4/0 L2:6/0" = available/reserved per batch, first expiry first. */
async function batchState(productId = milk): Promise<string> {
  const r = await inv.listProductBatches({ productId, warehouseId: wh, includeEmpty: true });
  return r.batches.map((b) => `${b.batchNumber}:${Number(b.availableQty)}/${Number(b.reservedQty)}`).join(" ");
}
async function auditCount(action: string, entityId: string): Promise<number> {
  const r = await owner<{ n: number }[]>`select count(*)::int as n from public.audit_logs where action = ${action} and entity_id = ${entityId}`;
  return r[0].n;
}
const orderInput = (productId: string, quantity: string, confirm = true) => ({
  channel: "manual" as const,
  warehouseId: wh,
  confirm,
  placeOfSupply: "27",
  customer: { name: "Batch Buyer" },
  lines: [{ productId, quantity, unitPrice: "100" }],
  idempotencyKey: key("order"),
});
async function transition(orderId: string, toStatus: "cancelled" | "shipped") {
  const [o] = await owner<{ updated_at: Date }[]>`select updated_at from public.orders where id = ${orderId}`;
  return orders.transitionOrderAction({ orderId, toStatus, expectedUpdatedAt: o.updated_at.toISOString(), reason: "test", idempotencyKey: key("move") });
}
/** Serial connects: the Docker port proxy on Windows drops simultaneous cold connects. */
async function warmPool(): Promise<void> {
  const held: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    held.push(getClient()`select pg_sleep(1.5)`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await Promise.all(held);
}

before(async () => {
  await warmPool();
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  [{ today }] = await owner<{ today: string }[]>`select app.tenant_today(${TENANT_ONE}::uuid)::text as today`;
  [{ id: wh }] = await owner<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at limit 1`;
  await as("ops");
  const product = async (sku: string, extra: object) =>
    ok(await catalog.createProductAction({ sku: `${sku}-${RUN}`, name: `Stage 3A ${sku}`, sellingPrice: "100", costPrice: "41.25", ...extra })).productId;
  milk = await product("MILK", { trackExpiry: true, expiryWarningDays: 10 });
  made = await product("MADE", { replenishmentMode: "buy_when_ordered" });
  gift = await product("GIFT", { isBundle: true, costPrice: null, bundleItems: [{ componentProductId: milk, quantity: 2 }] });
  supplierId = ok(
    await procurement.saveSupplierAction({ name: `Dairy ${RUN}`, currency: "INR", products: [{ productId: made, defaultPrice: "37.5", isPreferred: true }] } as never)
  ).supplierId;
});

after(async () => {
  await owner.end();
  await closeAnonymousPools();
  await getClient().end({ timeout: 5 });
});

describe("batches", () => {
  it("goods receipt needs batches for a tracked SKU; warehouse staff receive without seeing a price", async () => {
    await as("ops");
    const po = ok(
      await procurement.savePurchaseOrderAction({ supplierId, warehouseId: wh, currency: "INR", lines: [{ productId: milk, quantity: "10", unitPrice: "35" }], idempotencyKey: key("po") } as never)
    );
    const [head] = await owner<{ updated_at: Date }[]>`select updated_at from public.purchase_orders where id = ${po.purchaseOrderId}`;
    ok(await procurement.transitionPurchaseOrderAction({ purchaseOrderId: po.purchaseOrderId, action: "send", expectedUpdatedAt: head.updated_at.toISOString() }));
    await as("warehouse");
    const detail = await pq.getReceivingDetail(po.purchaseOrderId);
    assert.equal(detail?.lines[0]?.trackExpiry, true);
    const itemId = detail!.lines[0]!.itemId;
    const receipt = (batches?: object[]) => ({ purchaseOrderId: po.purchaseOrderId, lines: [{ itemId, quantity: "10", ...(batches && { batches }) }], idempotencyKey: key("rcv") });
    denied(await procurement.receivePurchaseOrderAction(receipt() as never), "batch_required", "batch_required");
    denied(await procurement.receivePurchaseOrderAction(receipt([{ batchNumber: "L1", expiryDate: day(5), quantity: "4" }]) as never), "batch_invalid", "batch_quantity_mismatch");
    const done = ok(
      await procurement.receivePurchaseOrderAction(receipt([{ batchNumber: "L2", expiryDate: day(40), quantity: "6" }, { batchNumber: "L1", expiryDate: day(5), quantity: "4" }]) as never)
    );
    assert.doesNotMatch(JSON.stringify([detail, done]), /price|cost|35\.0/i);
    assert.equal(await batchState(), "L1:4/0 L2:6/0");
    const listed = (await inv.listProductBatches({ productId: milk })).batches;
    assert.deepEqual(listed.map((b) => [b.batchNumber, b.fefoRank, b.status, b.daysLeft]), [["L1", 1, "expiring_soon", 5], ["L2", 2, "fresh", 40]]);
  });

  it("orders and POS take the first expiry first; cancelling gives back the exact batches", async () => {
    await as("ops");
    const first = ok(await orders.createOrderAction(orderInput(milk, "5")));
    assert.equal(await batchState(), "L1:0/4 L2:5/1");
    // A combo needs 2 each, also by batch.
    const combo = ok(await orders.createOrderAction(orderInput(gift, "1")));
    assert.equal(await batchState(), "L1:0/4 L2:3/3");
    assert.deepEqual((await inv.listOrderBatchAllocations(first.orderId)).map((a) => `${a.batchNumber}:${Number(a.reservedQty)}`), ["L1:4", "L2:1"]);
    ok(await transition(first.orderId, "cancelled"));
    assert.equal(await batchState(), "L1:4/0 L2:4/2");
    ok(await transition(combo.orderId, "cancelled"));
    assert.equal(await batchState(), "L1:4/0 L2:6/0");

    const register = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `S3-${RUN}`, name: "Batch till" })).registerId;
    ok(await pos.openPosSessionAction({ registerId: register, openingFloat: "0", idempotencyKey: key("open") }));
    ok(
      await pos.posCheckoutAction({ registerId: register, lines: [{ productId: milk, quantity: "1" }], payments: [{ method: "cash", amount: "100" }], idempotencyKey: key("pos") } as never)
    );
    assert.equal(await batchState(), "L1:3/0 L2:6/0");
  });

  it("expired units are shown apart, never sold, and can be written off", async () => {
    await as("warehouse");
    const adjust = (quantityDelta: string, batches?: object[]) =>
      inventory.adjustStockAction({ warehouseId: wh, productId: milk, movementType: "adjustment", quantityDelta, reason: "shelf check", ...(batches && { batches }), idempotencyKey: key("adj") } as never);
    denied(await adjust("5"), "batch_required");
    ok(await adjust("5", [{ batchNumber: "L0", expiryDate: day(-1), quantity: "5" }]));

    await as("sales");
    const level = (await catalogQueries.getProductDetail(milk))!;
    assert.deepEqual([Number(level.product.stock.available), Number(level.product.stock.expired)], [9, 5]);
    assert.equal(Number((await catalogQueries.listAvailabilityAt(wh, [milk, gift])).get(milk)), 9);
    assert.equal(Number((await catalogQueries.listAvailabilityAt(wh, [milk, gift])).get(gift)), 4);

    await as("ops");
    denied(await orders.createOrderAction(orderInput(milk, "10")), "insufficient_unexpired_stock", "insufficient_unexpired_stock");
    denied(await orders.createOrderAction(orderInput(gift, "5")), "insufficient_unexpired_stock", "insufficient_unexpired_stock");
    denied(await orders.createOrderAction(orderInput(milk, "99")), "insufficient_unexpired_stock");
    assert.equal(await batchState(), "L0:5/0 L1:3/0 L2:6/0");

    const lists = await inv.listExpiringBatches({ q: RUN });
    assert.deepEqual([lists.expired.map((b) => b.batchNumber), lists.expiringSoon.map((b) => b.batchNumber), lists.totals], [["L0"], ["L1"], { expired: 1, expiringSoon: 1 }]);
  });

  it("a held batch that expired blocks dispatch until the order is reallocated", async () => {
    await as("ops");
    const o = ok(await orders.createOrderAction(orderInput(milk, "2")));
    await owner`update public.stock_batches set expiry_date = ${day(-2)}::date where product_id = ${milk} and batch_number = 'L1'`;
    denied(await transition(o.orderId, "shipped"), "insufficient_unexpired_stock", "reserved_batch_expired");
    assert.equal((await inv.listOrderBatchAllocations(o.orderId))[0]?.mustReallocate, true);
    const [row] = await owner<{ updated_at: Date }[]>`select updated_at from public.orders where id = ${o.orderId}`;
    const input = { orderId: o.orderId, expectedUpdatedAt: row.updated_at.toISOString(), idempotencyKey: key("realloc") };
    await as("warehouse");
    denied(await orders.reallocateOrderBatchesAction(input), "forbidden");
    await as("ops");
    ok(await orders.reallocateOrderBatchesAction(input));
    assert.equal(ok(await orders.reallocateOrderBatchesAction(input)).replayed, true);
    assert.equal(await auditCount("order.batches_reallocated", o.orderId), 1);
    ok(await transition(o.orderId, "shipped"));
    assert.equal(await batchState(), "L1:3/0 L0:5/0 L2:4/0");
  });

  it("an edit that does not mention the stocking settings keeps them; tracking is locked while stock is on hand", async () => {
    await as("ops");
    const read = async () => (await catalogQueries.getProductDetail(milk))!.product;
    const p = await read();
    const edit = { productId: milk, expectedUpdatedAt: p.updatedAt, sku: p.sku, name: "Renamed", sellingPrice: "100", costPrice: "41.25" };
    ok(await catalog.updateProductAction(edit));
    const now = await read();
    assert.deepEqual([now.name, now.trackExpiry, now.expiryWarningDays, now.replenishmentMode], ["Renamed", true, 10, "keep_in_stock"]);
    denied(await catalog.updateProductAction({ ...edit, trackExpiry: false }), "stale");
    denied(await catalog.updateProductAction({ ...edit, expectedUpdatedAt: now.updatedAt, trackExpiry: false }), "expiry_tracking_locked", "track_expiry");
  });
});

describe("buying list", () => {
  it("open demand becomes a draft once, priced from the supplier; staff see no cost and cannot draft", async () => {
    await as("ops");
    ok(await orders.createOrderAction(orderInput(made, "7", false)));
    const line = async () => {
      const list = await inv.getBuyingList({ warehouseId: wh });
      return list.buyWhenOrdered.flatMap((g) => g.lines.map((l) => ({ ...l, group: g }))).find((l) => l.productId === made);
    };
    const mine = await line();
    assert.deepEqual([mine?.suggestedQty, mine?.group.supplierId, mine?.cost?.supplierPrice], ["7.0000", supplierId, "37.5000"]);
    const input = { supplierId, warehouseId: wh, notes: null, lines: [{ productId: made, quantity: "7", suggestedQty: "7" }], idempotencyKey: key("draft") };

    await as("warehouse");
    const blind = await inv.getBuyingList({ warehouseId: wh });
    assert.equal(blind.costVisible, false);
    assert.ok(blind.buyWhenOrdered.some((g) => g.lines.some((l) => l.productId === made)));
    assert.doesNotMatch(JSON.stringify(blind), /"cost"|37\.5|41\.25|supplierPrice|unitCost/);
    denied(await procurement.createDraftPoFromBuyingListAction(input), "forbidden");
    for (const who of ["sales", "viewer"]) {
      await as(who);
      await assert.rejects(inv.getBuyingList(), forbidden, who);
    }

    await as("ops");
    const draft = ok(await procurement.createDraftPoFromBuyingListAction(input));
    assert.deepEqual([draft.status, draft.unpricedSkus, draft.replayed], ["draft", [], false]);
    assert.equal(Number(draft.total), 262.5);
    const again = ok(await procurement.createDraftPoFromBuyingListAction(input));
    assert.deepEqual([again.purchaseOrderId, again.replayed], [draft.purchaseOrderId, true]);
    assert.equal(await auditCount("purchase_order.created", draft.purchaseOrderId), 1);
    assert.equal(await line(), undefined, "drafted units count as ordered");
    denied(await procurement.createDraftPoFromBuyingListAction({ ...input, idempotencyKey: key("draft2") }), "stale", "buying_list_changed");
  });

  it("two people drafting the same line at once get one draft, also when it covers only part of the demand", async () => {
    await as("ops");
    ok(await orders.createOrderAction(orderInput(made, "3", false)));
    const attempt = () =>
      procurement.createDraftPoFromBuyingListAction({ supplierId, warehouseId: wh, notes: null, lines: [{ productId: made, quantity: "1", suggestedQty: "3" }], idempotencyKey: key("race") });
    const results = await Promise.all([attempt(), attempt()]);
    assert.deepEqual(results.map((r) => (r.ok ? "ok" : r.error)).sort(), ["ok", "stale"]);
  });
});

describe("stock counts", () => {
  it("staff count without costs, a manager posts; a movement in between stops the approval", async () => {
    await as("warehouse");
    const created = ok(await counts.createStockCountSessionAction({ warehouseId: wh, productIds: [milk], idempotencyKey: key("count") }));
    let s = (await inv.getStockCountSession(created.sessionId))!;
    assert.deepEqual(s.lines.map((l) => [l.batch?.batchNumber, Number(l.expectedQty)]), [["L1", 3], ["L0", 5], ["L2", 4]]);
    assert.doesNotMatch(JSON.stringify(s), /cost|price|value|41\.25|@/i);
    const lineId = (batch: string) => s.lines.find((l) => l.batch?.batchNumber === batch)!.id;
    ok(await counts.saveStockCountLinesAction({ sessionId: s.id, lines: [{ lineId: lineId("L2"), countedQty: "3", reason: "one broken" }, { lineId: lineId("L1"), countedQty: "3" }] }));
    s = (await inv.getStockCountSession(s.id))!;
    denied(await counts.submitStockCountAction({ sessionId: s.id, expectedUpdatedAt: s.updatedAt }), "stock_count_state", "uncounted_lines");
    ok(await counts.submitStockCountAction({ sessionId: s.id, expectedUpdatedAt: s.updatedAt, allowUncounted: true }));
    s = (await inv.getStockCountSession(s.id))!;
    denied(await counts.approveStockCountAction({ sessionId: s.id, expectedUpdatedAt: s.updatedAt, idempotencyKey: key("appr") }), "forbidden");

    await as("ops");
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: milk, movementType: "receipt", quantityDelta: "1", batches: [{ batchNumber: "L2", expiryDate: day(40), quantity: "1" }], idempotencyKey: key("mid") } as never));
    denied(await counts.approveStockCountAction({ sessionId: s.id, expectedUpdatedAt: s.updatedAt, idempotencyKey: key("appr") }), "stock_count_state", "stock_moved");
    s = (await inv.getStockCountSession(s.id))!;
    assert.deepEqual([s.status, s.lines.filter((l) => l.stockMoved).map((l) => l.batch?.batchNumber)], ["pending_approval", ["L2"]]);

    await as("warehouse");
    // Typed next to an older stock level, or only the reason changed: the line stays "moved" and keeps its expected quantity.
    for (const stale of [{ seenQty: "4" }, { reason: "just a note" }]) {
      const refused = ok(await counts.saveStockCountLinesAction({ sessionId: s.id, lines: [{ lineId: lineId("L2"), countedQty: "9", ...stale }] }));
      assert.deepEqual(refused.movedLineIds, [lineId("L2")]);
      assert.equal(Number((await inv.getStockCountSession(s.id))!.lines.find((l) => l.id === lineId("L2"))!.countedQty), 3, "a count that doesn't belong to the stock of now is not stored");
    }
    s = (await inv.getStockCountSession(s.id))!;
    const l2 = s.lines.find((l) => l.id === lineId("L2"))!;
    assert.deepEqual([Number(l2.expectedQty), Number(l2.onHandQty)], [4, 5]);
    ok(await counts.submitStockCountAction({ sessionId: s.id, expectedUpdatedAt: s.updatedAt, allowUncounted: true }));
    const saved = ok(await counts.saveStockCountLinesAction({ sessionId: s.id, lines: [{ lineId: lineId("L2"), countedQty: "4", seenQty: l2.onHandQty }] }));
    assert.deepEqual([saved.reopened, saved.movedLineIds], [true, []]);
    // A colleague's old tab still shows 4 on the shelf. Expected and live agree again by now, so only the figure they saw gives it away.
    const oldTab = ok(await counts.saveStockCountLinesAction({ sessionId: s.id, lines: [{ lineId: lineId("L2"), countedQty: "4", seenQty: "4" }] }));
    assert.deepEqual([oldTab.savedCount, oldTab.movedLineIds], [0, [lineId("L2")]]);
    // The same old tab saves only a reason: it still carries its old quantity, which must not replace the recount.
    const noteOnly = ok(await counts.saveStockCountLinesAction({ sessionId: s.id, lines: [{ lineId: lineId("L2"), countedQty: "3", reason: "note" }] }));
    const kept = (await inv.getStockCountSession(s.id))!.lines.find((l) => l.id === lineId("L2"))!;
    assert.deepEqual([Number(kept.countedQty), Number(kept.expectedQty), kept.reason], [4, 5, "note"]);
    // Two people find the same item: the second is told, the first count stays.
    denied(
      await counts.saveStockCountLinesAction({ sessionId: s.id, lines: [{ productId: milk, batchNumber: "L2", expiryDate: day(40), countedQty: "1" }] }),
      "stock_count_state", "already_counted"
    );
    const submitted = ok(await counts.submitStockCountAction({ sessionId: s.id, expectedUpdatedAt: noteOnly.updatedAt, allowUncounted: true }));
    await as("ops");
    const approve = { sessionId: s.id, expectedUpdatedAt: submitted.updatedAt, idempotencyKey: key("appr") };
    const posted = ok(await counts.approveStockCountAction(approve));
    assert.deepEqual([posted.status, posted.adjustedLines, posted.unitsAdded, posted.unitsRemoved, posted.countedByApprover], ["posted", 1, "0.0000", "1.0000", false]);
    assert.equal(ok(await counts.approveStockCountAction(approve)).replayed, true);
    assert.equal(await batchState(), "L1:3/0 L0:5/0 L2:4/0");
    assert.equal(await auditCount("stock.count_approved", s.id), 1);
    denied(await counts.cancelStockCountAction({ sessionId: s.id, expectedUpdatedAt: posted.updatedAt, reason: "too late" }), "stock_count_state", "posted");
    const [ledger] = await owner<{ n: number }[]>`select count(*)::int as n from public.stock_ledger where reference_type = 'stock_count' and reference_id = ${s.id}`;
    assert.equal(ledger.n, 1);
  });

  it("only stock roles reach counts", async () => {
    for (const who of ["sales", "viewer"]) {
      await as(who);
      await assert.rejects(inv.listStockCountSessions(), forbidden, who);
      denied(await counts.createStockCountSessionAction({ warehouseId: wh, idempotencyKey: key("no") }), "forbidden");
    }
    await as("warehouse");
    const list = await inv.listStockCountSessions({ status: "posted" });
    assert.ok(list.rows.some((r) => r.varianceCount === 1));
  });
});

describe("expiry alerts", () => {
  it("the cron run raises one digest per event and day", async () => {
    await owner`delete from public.expiry_scan_state where tenant_id = ${TENANT_ONE}`;
    await owner`delete from public.notifications where tenant_id = ${TENANT_ONE} and event_type like 'inventory.expir%'`;
    const run = () => runNotificationWorker({ tenantId: null, sandboxOnly: false, scanDue: true, limit: 1 });
    assert.ok((await run()).dueRaised >= 1);
    await run();
    const alerts = await owner<{ event_type: string; n: number }[]>`
      select event_type, count(*)::int as n from public.notifications where tenant_id = ${TENANT_ONE} and event_type like 'inventory.expir%' group by 1`;
    assert.ok(alerts.some((a) => a.event_type === "inventory.expired"));
    // Earlier runs on the same database may leave other batches behind, still one digest per event.
    assert.ok(alerts.every((a) => a.n === 1), JSON.stringify(alerts));
  });
});

describe("batches through the other stock actions", () => {
  it("write-off, transfer with a damaged unit, return and RTO name their batch", async () => {
    await as("ops");
    const skim = ok(await catalog.createProductAction({ sku: `SKIM-${RUN}`, name: "Skim", sellingPrice: "100", trackExpiry: true })).productId;
    const batch = (batchNumber: string, offset: number, quantity: string) => ({ batchNumber, expiryDate: day(offset), quantity });
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: skim, movementType: "receipt", quantityDelta: "10", batches: [batch("S1", 20, "4"), batch("S2", 50, "6")], idempotencyKey: key("in") }));
    const move = { warehouseId: wh, productId: skim, fromBucket: "available" as const, toBucket: "damaged" as const, quantity: "1", reason: "leaking" };
    denied(await inventory.moveStockBucketAction({ ...move, idempotencyKey: key("mv") }), "batch_required");
    ok(await inventory.moveStockBucketAction({ ...move, batches: [batch("S2", 50, "1")], idempotencyKey: key("mv") }));
    assert.equal(await batchState(skim), "S1:4/0 S2:5/0");

    const [other] = await owner<{ id: string }[]>`
      insert into public.warehouses (tenant_id, code, name) values (${TENANT_ONE}, ${`ZZ-S3-${RUN}`.slice(0, 20)}, 'Stage 3A second') returning id`;
    const sent = ok(await inventory.dispatchTransferAction({ fromWarehouseId: wh, toWarehouseId: other.id, productId: skim, quantity: "5", idempotencyKey: key("tr") }));
    const listed = (await catalogQueries.listTransfers({ status: "in_transit" })).find((t) => t.id === sent.transferId);
    assert.deepEqual(listed?.batches.map((b) => `${b.batchNumber}:${Number(b.quantity)}`), ["S1:4", "S2:1"]);
    const receive = { transferId: sent.transferId!, damagedQuantity: "1" };
    denied(await inventory.receiveTransferAction({ ...receive, idempotencyKey: key("tr") }), "batch_required");
    ok(await inventory.receiveTransferAction({ ...receive, batches: [{ ...batch("S1", 20, "1"), bucket: "damaged" }, { ...batch("S1", 20, "3"), bucket: "available" }, { ...batch("S2", 50, "1"), bucket: "available" }], idempotencyKey: key("tr") }));
    const there = (await inv.listProductBatches({ productId: skim, warehouseId: other.id })).batches;
    assert.deepEqual(there.map((b) => [b.batchNumber, Number(b.availableQty), Number(b.damagedQty)]), [["S1", 3, 1], ["S2", 1, 0]]);

    // S2 4 left here: ship 3, one comes back over the counter, two as an RTO parcel.
    const o = ok(await orders.createOrderAction(orderInput(skim, "3")));
    ok(await transition(o.orderId, "shipped"));
    const back = { warehouseId: wh, productId: skim, quantity: "1", condition: "resellable" as const, referenceType: "order" as const, referenceId: o.orderId };
    denied(await inventory.recordReturnAction({ ...back, batches: [batch("S1", 20, "1")], idempotencyKey: key("ret") }), "batch_invalid", "batch_not_in_order");
    ok(await inventory.recordReturnAction({ ...back, batches: [batch("S2", 50, "1")], idempotencyKey: key("ret") }));
    const awb = `S3A-${RUN}`;
    await owner`insert into public.shipments (tenant_id, order_id, provider, route, status, awb) values (${TENANT_ONE}, ${o.orderId}, 'manual_transport', 'manual', 'rto_in_transit', ${awb})`;
    const [item] = await owner<{ id: string }[]>`select id from public.order_items where order_id = ${o.orderId}`;
    const parcel = { awb, items: [{ orderItemId: item.id, availableQty: "1", damagedQty: "1" }] };
    await as("warehouse");
    denied(await logistics.receiveRtoAction({ ...parcel, idempotencyKey: key("rto") } as never), "batch_required", "batch_required");
    ok(await logistics.receiveRtoAction({ ...parcel, batches: [{ productId: skim, bucket: "available", ...batch("S2", 50, "1") }], idempotencyKey: key("rto") } as never));
    assert.equal(await batchState(skim), "S1:0/0 S2:3/0");
  });

  it("two orders for the last unexpired units: one wins, the other is refused, nothing goes negative", async () => {
    await as("ops");
    const last = ok(await catalog.createProductAction({ sku: `LAST-${RUN}`, name: "Last units", sellingPrice: "100", trackExpiry: true })).productId;
    const batches = [{ batchNumber: "OLD", expiryDate: day(-3), quantity: "5" }, { batchNumber: "A", expiryDate: day(5), quantity: "2" }, { batchNumber: "B", expiryDate: day(9), quantity: "1" }];
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: last, movementType: "receipt", quantityDelta: "8", batches, idempotencyKey: key("in") }));
    const results = await Promise.all([1, 2, 3].map(() => orders.createOrderAction(orderInput(last, "3"))));
    assert.deepEqual(results.map((r) => (r.ok ? "ok" : r.error)).sort(), ["insufficient_unexpired_stock", "insufficient_unexpired_stock", "ok"]);
    assert.equal(await batchState(last), "OLD:5/0 A:0/2 B:0/1");
  });

  it("CSV import creates a tracked SKU from its batch rows and shows the batch in the preview", async () => {
    await as("ops");
    const sku = `CSV3A-${RUN}`;
    const file = (text: string, extra: Record<string, string> = {}) => {
      const fd = new FormData();
      fd.set("file", new File([text], "stock.csv", { type: "text/csv" }));
      for (const [k, v] of Object.entries(extra)) fd.set(k, v);
      return fd;
    };
    const text = `sku,name,selling_price,stock_qty,batch_number,expiry_date\n${sku},Curd,30,5,C1,${day(15)}\n${sku},,,7,C2,${day(25)}\n`;
    const preview = ok(await catalog.previewCatalogImportAction(file(text)));
    assert.deepEqual(preview.rows.map((r) => [r.action, r.batchNumber, r.expiryDate]), [["create", "C1", day(15)], ["stock_in", "C2", day(25)]]);
    ok(await catalog.commitCatalogImportAction(file(text, { idempotencyKey: key("csv") })));
    const product = await catalogQueries.findProductByCode(sku);
    assert.equal(product?.trackExpiry, true);
    assert.equal(Number(product?.stock.available), 12);
  });
});
