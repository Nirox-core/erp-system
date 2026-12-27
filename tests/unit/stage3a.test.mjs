import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CATALOG_IMPORT_HEADERS, parseCatalogImport, toRpcRows } from "../../lib/catalog/csv-import.ts";
import { productCreateSchema, productUpdateSchema, stockAdjustSchema, stockTransferReceiveSchema, toRpcBatches } from "../../lib/catalog/schemas.ts";
import { classifyExpiry, rankFefo } from "../../lib/inventory/batches.ts";
import { buildBuyingList, suggestBuy } from "../../lib/inventory/buying-list.ts";
import { countSummary, countVariance } from "../../lib/inventory/counts.ts";
import { buyingListDraftSchema, stockCountSaveSchema } from "../../lib/inventory/schemas.ts";
import { eventRoles, listLink } from "../../lib/notifications/events.ts";
import { can } from "../../lib/auth/rbac.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const issues = (r) => r.error.issues.map((i) => `${i.path.join(".")}:${i.message}`);

describe("expiry and FEFO", () => {
  it("keeps a batch sellable through its expiry date", () => {
    assert.deepEqual(classifyExpiry("2026-03-01", "2026-03-01", 30), { status: "expiring_soon", daysLeft: 0 });
    assert.deepEqual(classifyExpiry("2026-02-28", "2026-03-01", 30), { status: "expired", daysLeft: -1 });
    assert.equal(classifyExpiry("2026-03-31", "2026-03-01", 30).status, "expiring_soon");
    assert.equal(classifyExpiry("2026-04-01", "2026-03-01", 30).status, "fresh");
    assert.throws(() => classifyExpiry("01/03/2026", "2026-03-01", 30));
  });

  it("ranks first expiry first per location, then by id; expired and empty batches get no rank", () => {
    const b = (n, warehouseId, expiryDate, availableQty = "5.0000") => ({ id: id(n), warehouseId, expiryDate, availableQty });
    const ranks = rankFefo([b(1, "w1", "2026-05-01"), b(3, "w1", "2026-04-01"), b(2, "w1", "2026-04-01"), b(4, "w1", "2026-02-28"), b(5, "w1", "2026-03-10", "0.0000"), b(6, "w2", "2027-01-01")], "2026-03-01");
    assert.deepEqual([...ranks].sort(), [[id(1), 3], [id(2), 1], [id(3), 2], [id(6), 1]]);
  });
});

const fact = (over) => ({
  productId: id(1), sku: "A", name: "A", uom: "ea", mode: "buy_when_ordered", trackExpiry: false, warehouseId: id(9), warehouseCode: "W1",
  demandQty: "0.0000", comboDemandQty: "0.0000", packingDemandQty: "0.0000", reservedQty: "0.0000", orderCount: 0, availableQty: "0.0000", expiredQty: "0.0000", onOrderQty: "0.0000",
  draftQty: "0.0000", reorderPoint: "0.0000", reorderQty: null, supplierId: null, supplierName: null, supplierSku: null, leadTimeDays: null,
  supplierCurrency: null, supplierPrice: null, unitCost: "12.5000", ...over,
});

describe("buying list", () => {
  it("buy_when_ordered: open demand less reserved, sellable, ordered and drafted units", () => {
    // 10 ordered (4 of them through combos), 3 already reserved, 2 sellable, 1 on order, 0.5 drafted.
    const f = fact({ demandQty: "10.0000", comboDemandQty: "4.0000", reservedQty: "3.0000", availableQty: "2.0000", onOrderQty: "1.0000", draftQty: "0.5000" });
    assert.equal(suggestBuy(f), "3.5000");
    // Expired units on the shelf cover nothing.
    assert.equal(suggestBuy({ ...f, expiredQty: "100.0000" }), "3.5000");
    assert.equal(suggestBuy({ ...f, availableQty: "50.0000" }), "0.0000");
  });

  it("keep_in_stock: reorder quantity, or the shortfall when larger; exact decimals", () => {
    const f = fact({ mode: "keep_in_stock", reorderPoint: "10.0000", availableQty: "6.9000", onOrderQty: "0.1000" });
    assert.equal(suggestBuy(f), "3.0000");
    assert.equal(suggestBuy({ ...f, reorderQty: "24.0000" }), "24.0000");
    assert.equal(suggestBuy({ ...f, reorderQty: "2.0000" }), "3.0000");
    assert.equal(suggestBuy({ ...f, draftQty: "3.0000", reorderQty: "24.0000" }), "0.0000", "at the reorder point: nothing");
  });

  it("groups by supplier with the unassigned group last, and strips every cost for other roles", () => {
    const facts = [
      fact({ demandQty: "2.0000" }),
      fact({ productId: id(2), sku: "B", demandQty: "3.0000", supplierId: id(20), supplierName: "Zed", supplierCurrency: "INR", supplierPrice: "0.3333" }),
      fact({ productId: id(3), sku: "C", mode: "keep_in_stock", reorderPoint: "5.0000", supplierId: id(21), supplierName: "Acme", supplierCurrency: "INR" }),
      fact({ productId: id(4), sku: "D", demandQty: "1.0000", availableQty: "1.0000" }),
    ];
    const list = buildBuyingList(facts, { truncated: false, costVisible: true });
    assert.deepEqual(list.buyWhenOrdered.map((g) => [g.supplierName, g.lines.map((l) => l.sku).join(), g.cost.estimatedTotal, g.cost.unpricedLines]), [["Zed", "B", "0.9999", 0], ["Unassigned Supplier", "A", "0.0000", 1]]);
    assert.deepEqual(list.keepInStock.map((g) => g.supplierName), ["Acme"]);
    const blind = JSON.stringify(buildBuyingList(facts, { truncated: false, costVisible: false }));
    assert.doesNotMatch(blind, /"cost"|supplierPrice|unitCost|supplierCurrency|estimatedTotal|0\.3333|12\.5/);
  });

  it("a draft names each product once and never a tenant or status", () => {
    const base = { supplierId: id(1), warehouseId: id(2), lines: [{ productId: id(3), quantity: "2", suggestedQty: "2" }], idempotencyKey: "draft-key-1" };
    assert.ok(buyingListDraftSchema.safeParse(base).success);
    assert.ok(!buyingListDraftSchema.safeParse({ ...base, status: "sent" }).success);
    assert.ok(!buyingListDraftSchema.safeParse({ ...base, lines: [...base.lines, ...base.lines] }).success);
    assert.ok(!buyingListDraftSchema.safeParse({ ...base, lines: [{ productId: id(3), quantity: "0", suggestedQty: "2" }] }).success);
    assert.ok(!buyingListDraftSchema.safeParse({ ...base, lines: [{ productId: id(3), quantity: "2" }] }).success, "the figure the list showed is required");
    assert.ok(!buyingListDraftSchema.safeParse({ ...base, idempotencyKey: "k".repeat(97) }).success);
  });
});

describe("stock counts", () => {
  it("computes variances exactly and never reads an uncounted line as zero", () => {
    assert.equal(countVariance("10.1000", "10.3000"), "0.2000");
    assert.equal(countVariance("10.0000", null), null);
    assert.deepEqual(countSummary([{ expectedQty: "10.0000", countedQty: "9.5000" }, { expectedQty: "1.0000", countedQty: "4.0000" }, { expectedQty: "7.0000", countedQty: "7.0000" }, { expectedQty: "5.0000", countedQty: null }]), {
      lines: 4, counted: 3, uncounted: 1, linesWithVariance: 2, unitsAdded: "3.0000", unitsRemoved: "0.5000",
    });
  });

  it("a saved line is an existing line or a product, never both", () => {
    const save = (line) => stockCountSaveSchema.safeParse({ sessionId: id(1), lines: [{ countedQty: "0", ...line }] });
    assert.ok(save({ lineId: id(2) }).success);
    assert.ok(save({ productId: id(3), batchNumber: "B1", expiryDate: "2027-01-01" }).success);
    assert.ok(!save({}).success);
    assert.ok(!save({ lineId: id(2), productId: id(3) }).success);
    assert.ok(!save({ productId: id(3), batchNumber: "B1" }).success);
    assert.ok(!save({ lineId: id(2), countedQty: "-1" }).success);
  });

  it("only managers approve; sales reps and viewers see neither counts nor the buying list", () => {
    assert.ok(can("warehouse_staff", "inventory.count") && !can("warehouse_staff", "inventory.count_approve"));
    for (const role of ["sales_rep", "viewer"]) for (const p of ["inventory.count", "inventory.count_approve", "procurement.buying_list"]) assert.ok(!can(role, p), `${role} ${p}`);
  });
});

describe("batch inputs", () => {
  const adjust = { warehouseId: id(1), productId: id(2), movementType: "receipt", quantityDelta: "5", idempotencyKey: "adjust-key-1" };
  it("needs a number and a real expiry date, once per batch", () => {
    const parse = (batches) => stockAdjustSchema.safeParse({ ...adjust, batches });
    const ok = parse([{ batchNumber: " L1 ", expiryDate: "2028-02-29", mfgDate: "2027-01-01", quantity: "5" }]);
    assert.deepEqual(toRpcBatches(ok.data.batches), [{ batch_number: "L1", expiry_date: "2028-02-29", mfg_date: "2027-01-01", quantity: "5" }]);
    assert.equal(toRpcBatches(stockAdjustSchema.parse(adjust).batches), null, "no batches: the RPC gets NULL as before");
    assert.deepEqual(issues(parse([{ batchNumber: "L1", quantity: "5" }])), ["batches.0.expiryDate:required"]);
    assert.ok(!parse([{ batchNumber: "L1", expiryDate: "2027-02-29", quantity: "5" }]).success);
    assert.ok(!parse([{ batchNumber: "L1", expiryDate: "2027-01-01", mfgDate: "2027-01-02", quantity: "5" }]).success);
    assert.ok(!parse([{ batchNumber: "L1", expiryDate: "2027-01-01", quantity: "2" }, { batchNumber: "l1", expiryDate: "2027-01-01", quantity: "3" }]).success);
  });
  it("a transfer may split one batch into good and damaged units", () => {
    const b = { batchNumber: "L1", expiryDate: "2027-01-01", quantity: "1" };
    assert.ok(stockTransferReceiveSchema.safeParse({ transferId: id(1), idempotencyKey: "receive-key", damagedQuantity: "1", batches: [{ ...b, bucket: "available" }, { ...b, bucket: "damaged" }] }).success);
  });
});

describe("product stocking settings", () => {
  const create = { sku: "A1", name: "A" };
  it("defaults on create, refuses expiry tracking on a combo or an untracked product", () => {
    const p = productCreateSchema.parse(create);
    assert.deepEqual([p.trackExpiry, p.expiryWarningDays, p.replenishmentMode], [false, 30, "keep_in_stock"]);
    assert.ok(issues(productCreateSchema.safeParse({ ...create, isBundle: true, trackExpiry: true, bundleItems: [{ componentProductId: id(1), quantity: 1 }] })).includes("trackExpiry:bundle_cannot_track_expiry"));
    assert.ok(issues(productCreateSchema.safeParse({ ...create, trackInventory: false, trackExpiry: true })).includes("trackExpiry:needs_stock_tracking"));
    for (const expiryWarningDays of [0, 366, 1.5]) assert.ok(!productCreateSchema.safeParse({ ...create, expiryWarningDays }).success);
  });
  it("an update that does not mention them leaves them alone", () => {
    const u = productUpdateSchema.parse({ ...create, productId: id(1), expectedUpdatedAt: "2026-01-01T00:00:00Z" });
    assert.deepEqual([u.trackExpiry, u.expiryWarningDays, u.replenishmentMode], [undefined, undefined, undefined]);
  });
});

describe("CSV batches", () => {
  const row = (v) => CATALOG_IMPORT_HEADERS.map((h) => v[h] ?? "").join(",");
  const parse = (...rows) => parseCatalogImport([CATALOG_IMPORT_HEADERS.join(","), ...rows.map(row)].join("\n"));
  it("takes one row per batch and reports incomplete ones", () => {
    const base = { sku: "MILK", stock_qty: "5", batch_number: "B1", expiry_date: "2027-01-01" };
    const r = parse(base, { ...base, batch_number: "B2" }, { ...base, batch_number: "b1" }, { ...base, expiry_date: "" }, { ...base, batch_number: "B3", expiry_date: "01/01/2027" }, { ...base, batch_number: "B4", mfg_date: "2027-02-01" }, { ...base, batch_number: "=B5" });
    assert.deepEqual(toRpcRows(r.rows).map((x) => [x.batch_number, x.expiry_date, x.mfg_date]), [["B1", "2027-01-01", null], ["B2", "2027-01-01", null]]);
    assert.deepEqual(r.invalid.map((x) => x.errors[0].code), ["duplicate_row", "batch_incomplete", "invalid_date", "mfg_after_expiry", "formula_injection"]);
  });
  it("still reads files without the new columns", () => {
    assert.equal(parseCatalogImport("sku,stock_qty\nA,5").rows[0].batch_number, null);
  });
});

describe("expiry alerts", () => {
  it("go to the stock roles and open the filtered inventory list", () => {
    for (const [event, link] of [["inventory.expiring_soon", "/inventory?expiry=expiring_soon"], ["inventory.expired", "/inventory?expiry=expired"]]) {
      assert.deepEqual(eventRoles(event), ["tenant_admin", "operations_manager", "warehouse_staff"]);
      assert.equal(listLink(event), link);
    }
  });
});
