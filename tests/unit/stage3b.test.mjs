import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { can } from "../../lib/auth/rbac.ts";
import { combinePickRows } from "../../lib/logistics/pick-list-core.ts";
import { renderCombinedPickList } from "../../lib/logistics/pick-list-pdf.ts";
import { applyPackingScan, carryPackingProgress, packingItemFor, packingRemaining, packingScans } from "../../lib/logistics/packing-scan.ts";
import { packingCompleteSchema, pickListCreateSchema } from "../../lib/logistics/pick-pack-schemas.ts";
import {
  evaluateOrderImport, importPlaceOfSupply, ORDER_IMPORT_PRESETS, ORDER_IMPORT_SAMPLE_HEADERS, OrderImportFileFailure, parseOrderDate, parseOrderImport, resolveLinePrice, sampleOrderImportRows,
} from "../../lib/orders/csv-import.ts";

const TODAY = "2026-12-26";
const HEAD = "order_ref,order_date,customer_name,customer_phone,shipping_address,city,state,postal_code,payment_type,sku,quantity,unit_price,discount";
const generic = (...rows) => parseOrderImport([HEAD, ...rows].join("\n"), "generic", TODAY);
const issues = (list) => list.map((i) => `${i.row}:${i.field}:${i.code}`);
const file = (preset, header, ...rows) => parseOrderImport([header, ...rows].join("\n"), preset, TODAY);
const fileCode = (fn) => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof OrderImportFileFailure, String(err));
    return `${err.code}:${err.column}`;
  }
  return assert.fail("expected a refusal");
};
const line = (over) => ({ row: 2, lineId: null, sku: "A", quantity: "1", unitPrice: null, lineTotal: null, discount: "0", ...over });

describe("order CSV: hostile and untidy files", () => {
  const FK = "Order Id,SKU,Quantity,Selling Price Per Item,Order State";
  it("a 2 MB cell or header is refused at once", () => {
    const started = performance.now();
    const n = 2_000_000;
    assert.match(fileCode(() => file("flipkart", ".".repeat(n) + "x", "a")), /^unknown_column:/);
    assert.match(fileCode(() => file("flipkart", ",".repeat(n), "a")), /^unknown_column:/);
    assert.deepEqual(issues(file("flipkart", FK, `OD1,a${"'".repeat(n)}x,1,5,`).errors), ["2:sku:too_long"]);
    assert.deepEqual(issues(file("flipkart", FK, `OD1,"a${'""'.repeat(n / 2)}x",1,5,`).errors), ["2:sku:too_long"]);
    assert.ok(performance.now() - started < 5000, `took ${performance.now() - started} ms`);
  });
  it("names the row as the spreadsheet shows it, blank lines counted", () => {
    assert.deepEqual(issues(generic("W1,,,,,,,,,A,1,5,", "", "", "W2,,,,,,,,,A,0,5,").errors), ["5:quantity:not_positive"]);
  });
  it("a mistake in a row that is left out doesn't hold up the file", () => {
    const r = file("flipkart", FK, "OD1,A,x,-,Cancelled", ",,,,Shipped", "OD2,A,1,5,Approved");
    assert.deepEqual([r.errors, r.skipped.map((s) => [s.row, s.ref, s.reason]), r.orders.length], [[], [[2, "OD1", "cancelled"], [3, "\u2014", "already_shipped"]], 1]);
  });
  it("amounts beyond the money columns are refused in the preview", () => {
    assert.deepEqual(issues(generic("W1,,,,,,,,,A,9999999999,9999999999,", "W2,,,,,,,,,A,2,10000000,").errors), ["2:quantity:amount_too_large"]);
  });
});

describe("order CSV: generic", () => {
  it("rows with the same order number are one order; later rows may leave the shared cells empty", () => {
    const r = generic("W1,2026-12-01,Asha,+91 98000,12 MG Road,Pune,Maharashtra,411001,cod,A,2,10.50,1", "w1,,,,,,,,,B,1,5,", "W2,01/12/2026,Vik,,X,Pune,MH,411001,prepaid,A,1,,0");
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.orders.map((o) => [o.ref, o.rows, o.paymentType, o.orderDate, o.customerPhone]), [["W1", [2, 3], "cod", "2026-12-01", "+91 98000"], ["W2", [4], "prepaid", "2026-12-01", null]]);
    assert.deepEqual(r.orders[0].lines.map((l) => [l.sku, l.quantity, l.unitPrice, l.discount]), [["A", "2", "10.5", "1"], ["B", "1", "5", "0"]]);
    assert.equal(r.orders[1].lines[0].unitPrice, null, "no price: the catalog price is used");
  });

  it("refuses formulas in every column, also after a space or a text marker", () => {
    for (const start of ["=", "+", "-", "@", " =", "'="]) {
      const r = generic(`W1,,${start}cmd|' /C calc'!A0,,,,,,prepaid,A,1,5,0`);
      assert.deepEqual(issues(r.errors).filter((e) => e.includes("formula")), ["2:customer_name:formula_injection"], start);
    }
    assert.deepEqual(issues(generic("W1,,X,+1+cmd|x,,,,,prepaid,A,1,5,0").errors), ["2:customer_phone:formula_injection"]);
    assert.deepEqual(issues(generic("W1,,X,,,,,,prepaid,A,-1,5,0").errors), ["2:quantity:formula_injection"]);
    assert.deepEqual(issues(generic("=W1,,X,,,,,,prepaid,A,1,5,0").errors), ["2:order_ref:formula_injection"]);
  });

  it("names conflicts, repeated items and bad cells by row", () => {
    const r = generic("W1,,Asha,,,,,,prepaid,A,1,5,0", "W1,,Vikram,,,,,,cod,a,1,5,0", "W2,2027-01-01,X,abc,,,,,cheque,A,0,1.23456,x", ",,,,,,,,,A,1,1,");
    assert.deepEqual(issues(r.errors).sort(), [
      "3:customer_name:order_conflict", "3:payment_type:order_conflict", "3:sku:duplicate_line", "4:customer_phone:invalid_phone", "4:discount:invalid_decimal", "4:order_date:date_in_future",
      "4:payment_type:unknown_payment", "4:quantity:not_positive", "4:unit_price:invalid_decimal", "5:order_ref:required",
    ]);
  });

  it("refuses numbers a spreadsheet shortened, commas in decimals and rows wider than the header", () => {
    assert.deepEqual(issues(generic("4.05E+17,,X,,,,,,prepaid,A,1,5,0").errors), ["2:order_ref:rounded_by_spreadsheet"]);
    assert.deepEqual(issues(generic('W1,,X,,,,,,prepaid,A,1,"1,29",0').errors), ["2:unit_price:invalid_decimal"]);
    assert.deepEqual(issues(generic("W1,,X,,,,,,prepaid,A,1,5,0,extra").errors), ["2:null:too_many_cells"]);
  });

  it("refuses files with the wrong columns, no rows, or more than 500 rows", () => {
    assert.equal(fileCode(() => file("generic", `${HEAD},note`, "x")), "unknown_column:note");
    assert.equal(fileCode(() => file("generic", HEAD.replace(",city", ""), "x")), "missing_column:city");
    assert.equal(fileCode(() => file("generic", `${HEAD},sku`, "x")), "duplicate_column:sku");
    assert.equal(fileCode(() => generic()), "empty:null");
    assert.equal(fileCode(() => generic(...Array.from({ length: 501 }, (_, i) => `W${i},,X,,,,,,prepaid,A,1,5,0`))), "too_many_rows:null");
    assert.equal(generic(...Array.from({ length: 500 }, (_, i) => `W${i},,X,,,,,,prepaid,A,1,5,0`)).orders.length, 500);
    assert.equal(fileCode(() => file("generic", HEAD, 'W1,"x')), "unterminated_quote:null");
  });

  it("splits a long address at a word and refuses one that does not fit", () => {
    const long = Array.from({ length: 50 }, (_, i) => `part${i}`).join(" ");
    const { line1, line2 } = generic(`W1,,X,,"${long}",Pune,MH,411001,prepaid,A,1,5,0`).orders[0].address;
    assert.ok(line1.length <= 200 && line2.length <= 200);
    assert.equal(`${line1} ${line2}`, long);
    assert.deepEqual(issues(generic(`W1,,X,,${"x".repeat(401)},Pune,MH,411001,prepaid,A,1,5,0`).errors), ["2:shipping_address:too_long"]);
  });
});

describe("order CSV: Flipkart", () => {
  const H = "ORDER ITEM ID,Order Id,Order Date,Order State,Seller-SKU,Quantity,Selling Price Per Item,Payment Mode,Buyer Name,City,State,PIN Code,Tax Rate";
  it("matches header variants, unwraps SKU markers, groups by order and keeps separate item numbers", () => {
    const r = file("flipkart", H, `'111,OD1,"Dec 24, 2026 10:15:00",Approved,"""SKU:TEE-1""",1,"₹1,299.00",Prepaid,Asha,Pune,Maharashtra,411001,=1+1`, `112,OD1,"Dec 24, 2026 10:15:00",Approved,TEE-1,2,1299,Prepaid,Asha,Pune,Maharashtra,411001,`);
    assert.deepEqual(r.errors, [], "a column we do not read is not checked");
    assert.equal(r.orders.length, 1);
    assert.deepEqual(r.orders[0].lines.map((l) => [l.lineId, l.sku, l.quantity, l.unitPrice]), [["111", "TEE-1", "1", "1299"], ["112", "TEE-1", "2", "1299"]]);
    assert.equal(r.orders[0].orderDate, "2026-12-24");
    assert.deepEqual(issues(file("flipkart", H, "111,OD1,,Approved,A,1,5,COD,,,,,", "111,OD1,,Approved,A,1,5,COD,,,,,").errors), ["3:line_id:duplicate_line"]);
  });

  it("leaves out rows that need no packing and says why", () => {
    const row = (n, state) => `${n},OD${n},,${state},A,1,5,COD,X,,,,`;
    const r = file("flipkart", H, row(1, "Cancelled"), row(2, "Delivered"), row(3, "Return Requested"), row(4, "Packed"));
    assert.deepEqual(r.skipped.map((s) => s.reason), ["cancelled", "already_shipped", "returned"]);
    assert.deepEqual(r.orders.map((o) => o.ref), ["OD4"]);
  });

  it("needs a price column, and a price in every row", () => {
    assert.equal(fileCode(() => file("flipkart", "Order Id,SKU,Quantity", "OD1,A,1")), "missing_column:selling price per item");
    assert.deepEqual(issues(file("flipkart", H, "1,OD1,,Approved,A,1,,COD,X,,,,").errors), ["2:unit_price:required"]);
  });
});

describe("order CSV: Amazon", () => {
  const H = ["order-id", "order-item-id", "purchase-date", "buyer-name", "recipient-name", "ship-phone-number", "sku", "quantity-purchased", "currency", "item-price", "shipping-price", "is-cod", "ship-address-1", "ship-city", "ship-state", "ship-postal-code", "ship-country"];
  const row = (over = {}) => H.map((h) => ({ "order-id": "400-1-1", "order-item-id": "9", "purchase-date": "2026-12-24T20:15:00+00:00", "buyer-name": "Payer", "recipient-name": "Asha", sku: "A", "quantity-purchased": "3", currency: "INR", "item-price": "100.00", "is-cod": "true", "ship-address-1": "1 Rd", "ship-postal-code": "411001", "ship-country": "IN", ...over })[h] ?? "");
  it("reads the tab-separated report: exact time, line total, cash on delivery, recipient", () => {
    const r = file("amazon", H.join("\t"), row({ "ship-phone-number": "+91 98000 ext. 12", "shipping-price": "40.00" }).join("\t"));
    assert.deepEqual(r.errors, []);
    const [o] = r.orders;
    assert.deepEqual([o.placedAt, o.orderDate, o.customerName, o.paymentType, o.currency, o.address.countryCode, o.customerPhone], ["2026-12-24T20:15:00.000Z", null, "Asha", "cod", "INR", "IN", null]);
    assert.deepEqual([o.lines[0].unitPrice, o.lines[0].lineTotal], [null, "100"]);
    assert.deepEqual(issues(r.warnings).sort(), ["2:customer_phone:phone_ignored"]);
    assert.equal(o.shippingFee, "40");
    for (const phone of ["+91+98000", "+1 ext. 1+cmd", "+91 98000 ext. 12|calc"]) assert.deepEqual(issues(file("amazon", H.join("\t"), row({ "ship-phone-number": phone }).join("\t")).errors), ["2:customer_phone:formula_injection"], phone);
  });

  it("the comma-separated form works too; FBA orders are left out; an extension in the phone is dropped with a warning", () => {
    const r = file("amazon", [...H, "fulfillment-channel"].join(","), [...row(), "Merchant"].join(","), [...row({ "order-id": "400-2-2" }), "Amazon"].join(","));
    assert.deepEqual([r.orders.length, r.skipped[0].reason], [1, "marketplace_fulfilled"]);
    assert.deepEqual(issues(file("amazon", H.join(","), row({ "ship-phone-number": "98000 ext. 12" }).join(",")).warnings), ["2:customer_phone:phone_ignored"]);
  });

  it("a total that does not divide evenly keeps the exact total", () => {
    assert.deepEqual(resolveLinePrice(line({ quantity: "3", lineTotal: "100" }), "INR"), { unitPrice: "33.34", discount: "0.02" });
    assert.deepEqual(resolveLinePrice(line({ quantity: "3", lineTotal: "100", discount: "10" }), "INR"), { unitPrice: "33.34", discount: "10.02" });
    assert.deepEqual(resolveLinePrice(line({ quantity: "3", lineTotal: "100" }), "JPY"), { unitPrice: "34", discount: "2" });
    assert.deepEqual(resolveLinePrice(line({ quantity: "2", lineTotal: "998" }), "INR"), { unitPrice: "499", discount: "0" });
    assert.deepEqual(resolveLinePrice(line({ unitPrice: "1.005" }), "INR"), { error: "too_many_decimals" });
    assert.deepEqual(resolveLinePrice(line({ unitPrice: "5", discount: "5.01" }), "INR"), { error: "discount_exceeds" });
    assert.deepEqual(resolveLinePrice(line({}), "INR"), { unitPrice: null, discount: "0" });
  });
});

describe("order CSV: samples, dates, states", () => {
  it("every sample file passes its own importer: one single-line and one multi-line order", () => {
    for (const preset of ORDER_IMPORT_PRESETS) {
      const r = file(preset, ORDER_IMPORT_SAMPLE_HEADERS[preset].join(","), ...sampleOrderImportRows(preset, TODAY).map((row) => row.join(",")));
      assert.deepEqual([r.errors, r.warnings, r.skipped], [[], [], []], preset);
      assert.deepEqual(r.orders.map((o) => o.lines.length), [1, 2], preset);
    }
  });

  it("reads the usual date formats, day first, and nothing impossible", () => {
    for (const v of ["2026-12-05", "05/12/2026", "5-12-2026 10:20", "05-Dec-2026", "5 December 2026", "Dec 05, 2026 10:20:30", "2026-12-05T10:20:30"]) assert.deepEqual(parseOrderDate(v), { orderDate: "2026-12-05" }, v);
    assert.deepEqual(parseOrderDate("2026-12-05T23:00:00+0530"), { placedAt: "2026-12-05T17:30:00.000Z" });
    for (const v of ["2026-02-30", "12/31/2026", "31/12/26", "soon", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z"]) assert.equal(parseOrderDate(v), null, v);
  });

  it("turns state names into GST codes and never guesses", () => {
    const place = (region, countryCode = null) => importPlaceOfSupply("IN_GST", "IN", { region, countryCode });
    for (const [name, code] of [["Maharashtra", "27"], ["MH", "27"], ["TAMIL NADU", "33"], ["Orissa", "21"], ["Jammu & Kashmir", "01"], ["Delhi", "07"]]) assert.deepEqual(place(name), { code }, name);
    assert.deepEqual(place("Atlantis"), { code: null, error: true });
    assert.deepEqual(place(null), { code: null, missing: true });
    assert.deepEqual(place("Texas", "US"), { code: null });
    assert.deepEqual(importPlaceOfSupply("UK_VAT", "GB", { region: "Kent", countryCode: null }), { code: null });
  });
});

describe("order CSV: catalog and stock", () => {
  const product = (id, sku, over = {}) => ({ id, sku, deleted: false, isBundle: false, trackInventory: true, components: [], ...over });
  const run = (orders, over = {}) =>
    evaluateOrderImport({
      orders: orders.map((lines, i) => ({ ref: `W${i}`, rows: [i + 2], lines: lines.map(([sku, quantity]) => line({ row: i + 2, sku, quantity })) })),
      products: [product("m", "MILK"), product("g", "GIFT", { isBundle: true, trackInventory: false, components: [{ productId: "m", quantity: "2" }] }), product("x", "OLD", { deleted: true }), product("e", "EMPTY", { isBundle: true, trackInventory: false }), product("s", "SERVICE", { trackInventory: false })],
      stock: new Map([["m", { sellable: "5", expired: "3" }]]), existingRefs: new Set(), confirm: true, ...over,
    });
  it("counts stock down through the file, combos included, and blames the order that no longer fits", () => {
    const r = run([[["GIFT", "2"]], [["milk", "2"]], [["MILK", "1"]], [["SERVICE", "99"]]]);
    assert.deepEqual(issues(r.errors), ["3:quantity:insufficient_unexpired_stock"]);
    assert.deepEqual(r.shortages.map((s) => [s.sku, s.needed, s.left]), [["milk", "2", "1"]]);
  });
  it("tells missing stock from expired stock; pending orders only get a warning", () => {
    assert.deepEqual(issues(run([[["MILK", "9"]]]).errors), ["2:quantity:insufficient_stock"]);
    const expired = new Map([["m", { sellable: "0", expired: "3" }]]);
    assert.deepEqual(issues(run([[["MILK", "2"]]], { stock: expired }).errors), ["2:quantity:expired_stock_only"]);
    const pending = run([[["MILK", "2"]]], { stock: expired, confirm: false });
    assert.deepEqual([pending.errors, issues(pending.warnings)], [[], ["2:quantity:expired_stock_only"]]);
  });
  it("refuses unknown, deleted, ambiguous and empty SKUs, and orders that exist", () => {
    assert.deepEqual(issues(run([[["NOPE", "1"]], [["OLD", "1"]], [["EMPTY", "1"]]]).errors), ["2:sku:unknown_sku", "3:sku:sku_deleted", "4:sku:bundle_empty"]);
    const twins = [product("a", "Tee"), product("b", "TEE")];
    assert.deepEqual(issues(run([[["tee", "1"]], [["TEE", "1"]]], { products: twins, stock: new Map([["b", { sellable: "9", expired: "0" }]]) }).errors), ["2:sku:sku_ambiguous"]);
    assert.deepEqual(issues(run([[["SERVICE", "1"]]], { existingRefs: new Set(["w0"]) }).errors), ["2:order_ref:duplicate_order"]);
  });
});

const pick = (over) => ({ orderId: "o1", orderNumber: "SO-1", productId: "p1", sku: "A", barcode: null, name: "A", uom: "ea", binCode: "B2", trackExpiry: false, batchId: null, batchNumber: null, expiryDate: null, quantity: "1.0000", expired: false, ...over });
describe("combined pick list", () => {
  it("sums orders per product and batch and walks bin, SKU, first expiry, batch; no bin comes last", () => {
    const b = (n, expiryDate, over) => pick({ productId: "p2", sku: "MILK", binCode: "A1", trackExpiry: true, batchId: n, batchNumber: n, expiryDate, ...over });
    const lines = combinePickRows([pick({ productId: "p3", sku: "0", binCode: null }), pick({}), b("L2", "2027-02-01"), b("L1", "2027-01-01", { quantity: "0.1000" }), b("L1", "2027-01-01", { orderId: "o2", orderNumber: "SO-0", quantity: "0.2000" }), b("L0", "2027-02-01", { expired: true })]);
    assert.deepEqual(lines.map((l) => [l.binCode, l.sku, l.batchNumber, l.totalQty, l.reservedBatchExpired]), [["A1", "MILK", "L1", "0.3", false], ["A1", "MILK", "L0", "1", true], ["A1", "MILK", "L2", "1", false], ["B2", "A", null, "1", false], [null, "0", null, "1", false]]);
    assert.deepEqual(lines[0].orders, [{ orderId: "o2", orderNumber: "SO-0", quantity: "0.2" }, { orderId: "o1", orderNumber: "SO-1", quantity: "0.1" }]);
  });

  it("prints every line on as many pages as needed, without money", () => {
    const lines = combinePickRows(Array.from({ length: 120 }, (_, i) => pick({ productId: `p${i}`, sku: `SKU-${String(i).padStart(3, "0")}`, name: "A long product name that wraps over more than one line", expired: i === 5, orderNumber: `SO-${i}` })));
    const pdf = Buffer.from(renderCombinedPickList({ number: "PL-0001", status: "open", warehouseCode: "W1", warehouseName: "Main", createdAt: "2026-12-26T00:00:00Z", orders: [{ orderId: "o", orderNumber: "SO-1", channel: "manual", status: "confirmed", excluded: false }], lines, manualItems: [{ orderId: "o", orderNumber: "SO-1", name: "Custom", sku: null, quantity: "1" }], associatedItems: [{ productId: "b", sku: "BOX-1", name: "Gift box", uom: "ea", quantityNeeded: "2" }] })).toString("latin1");
    assert.match(pdf, /Take along for packing/);
    assert.match(pdf, /2 x Gift box/);
    assert.ok(pdf.startsWith("%PDF-") && /Page 3/.test(pdf) && pdf.includes("SKU-119") && pdf.includes("EXPIRED BATCH"));
    assert.ok(!/\b(price|cost|total|INR|Rs)\b/i.test(pdf.replace(/\/\w+/g, "")), "no money word");
  });
});

describe("packing scan", () => {
  const batch = (batchId, batchNumber, expiryDate, requiredQty, expired = false) => ({ batchId, batchNumber, expiryDate, requiredQty, expired });
  const items = [
    { productId: "p1", sku: "BOX", barcode: "890", name: "Box", uom: "ea", requiredQty: "2", trackExpiry: false, reservedBatches: [] },
    { productId: "p2", sku: "890X", barcode: null, name: "Milk", uom: "ea", requiredQty: "3", trackExpiry: true, reservedBatches: [batch("b1", "L1", "2027-01-01", "2"), batch("b2", "L2", "2027-02-01", "1")] },
  ];
  const code = (r) => (r.ok ? "ok" : r.code);
  it("accepts the exact items and batches and nothing more", () => {
    let progress = {};
    for (const scan of [{ code: " 890 " }, { code: "box" }, { code: "890x", batchNumber: "l1", quantity: "2" }]) {
      const r = applyPackingScan(items, progress, scan);
      assert.ok(r.ok, code(r));
      progress = r.progress;
    }
    assert.deepEqual(packingRemaining(items, progress), { complete: false, remaining: [{ productId: "p2", batchId: "b2", quantity: "1" }] });
    assert.equal(code(applyPackingScan(items, progress, { code: "890" })), "over_scanned");
    assert.equal(code(applyPackingScan(items, progress, { code: "890X", batchNumber: "L1" })), "over_scanned", "the other batch still needs a unit");
    const last = applyPackingScan(items, progress, { code: "890X", batchNumber: "L2" });
    assert.equal(packingRemaining(items, last.progress).complete, true);
    assert.deepEqual(packingScans(last.progress), [{ productId: "p1", batchId: null, scannedQty: "2" }, { productId: "p2", batchId: "b1", scannedQty: "2" }, { productId: "p2", batchId: "b2", scannedQty: "1" }]);
    assert.deepEqual(Object.keys(progress).length, 2, "the earlier state is not changed");
  });
  it("refuses unknown codes, missing, wrong and expired batches, and bad quantities", () => {
    assert.equal(code(applyPackingScan(items, {}, { code: "" })), "unknown_item");
    assert.equal(code(applyPackingScan(items, {}, { code: "NOPE" })), "unknown_item");
    assert.equal(code(applyPackingScan(items, {}, { code: "890X" })), "batch_required");
    assert.equal(code(applyPackingScan(items, {}, { code: "890X", batchNumber: "L9" })), "wrong_batch");
    assert.equal(code(applyPackingScan(items, {}, { code: "890X", batchNumber: "L1", expiryDate: "2027-02-01" })), "wrong_batch");
    for (const quantity of ["0", "-1", "1e3", "x"]) assert.equal(code(applyPackingScan(items, {}, { code: "890", quantity })), "invalid_quantity", quantity);
    const old = [{ ...items[1], reservedBatches: [batch("b1", "L1", "2025-01-01", "3", true)] }];
    assert.equal(code(applyPackingScan(old, {}, { code: "890X", batchNumber: "L1" })), "reserved_batch_expired");
    assert.equal(packingRemaining(old, { "p2|b1": "3" }).complete, false);
    assert.equal(packingRemaining([{ ...items[1], reservedBatches: [] }], {}).complete, false, "nothing reserved is not complete");
  });
  it("one batch number with two expiry dates: fills the first expiry, then the second", () => {
    const twins = [{ ...items[1], requiredQty: "2", reservedBatches: [batch("b2", "L1", "2027-02-01", "1"), batch("b1", "L1", "2027-01-01", "1")] }];
    const one = applyPackingScan(twins, {}, { code: "890X", batchNumber: "L1" });
    const two = applyPackingScan(twins, one.progress, { code: "890X", batchNumber: "L1" });
    assert.deepEqual([one.batchId, two.batchId], ["b1", "b2"]);
  });
  it("after a reload, scans that the order still needs are kept and the rest is dropped", () => {
    const kept = { "p1|": "1", "p2|b1": "2", "p2|gone": "1", "p9|": "1" };
    assert.deepEqual(carryPackingProgress(items, kept), { "p1|": "1", "p2|b1": "2" });
    assert.deepEqual(carryPackingProgress([{ ...items[0], requiredQty: "1" }], { "p1|": "2" }), {}, "more than needed now: scan again");
    assert.equal(packingItemFor(items, "890x")?.productId, "p2");
    assert.equal(packingItemFor(items, "NOPE"), null);
  });
  it("input schemas refuse extra fields and too many rows", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const ok = { orderId: id, expectedUpdatedAt: "2026-12-26T00:00:00.000Z", scans: [{ productId: id, scannedQty: "1" }], idempotencyKey: "pack-0001" };
    assert.ok(packingCompleteSchema.safeParse(ok).success);
    for (const bad of [{ ...ok, tenantId: id }, { ...ok, scans: [{ productId: id, scannedQty: "0" }] }, { ...ok, scans: [{ productId: id, scannedQty: "1", sku: "x" }] }]) assert.equal(packingCompleteSchema.safeParse(bad).success, false);
    assert.equal(pickListCreateSchema.safeParse({ warehouseId: id, orderIds: Array(101).fill(id), idempotencyKey: "pick-0001" }).success, false);
  });
});

describe("Stage 3B roles and messages", () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const messages = JSON.parse(read("messages/en.json"));
  it("uploads are for managers, picking and packing also for the warehouse", () => {
    assert.deepEqual(["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"].map((r) => [can(r, "orders.manage"), can(r, "orders.fulfil")]), [[true, true], [true, true], [false, true], [false, false], [false, false]]);
  });
  it("every refusal of migration 037 and every issue code has a sentence", () => {
    const sql = read("supabase/migrations/20260106000037_stage3b_csv_orders_pick_pack.sql");
    for (const [, d] of sql.matchAll(/ERRCODE = 'OM05[56]', DETAIL = '([a-z_]+)'/g)) assert.ok(messages.errors.detail[d], d);
    for (const [, d] of sql.matchAll(/THEN '([a-z]+_[a-z_]+)'$/gm)) if (d !== "order_missing") assert.ok(messages.errors.detail[d], d);
    const code = read("lib/orders/csv-import.ts") + read("lib/orders/import-server.ts");
    const codes = [...code.matchAll(/(?:fail|warn)\([^;]*?, "([a-z]+(?:_[a-z]+)*)"/g), ...code.matchAll(/code: "([a-z]+(?:_[a-z]+)+)"/g), ...code.matchAll(/error: "([a-z_]+)"/g)].map((m) => m[1]);
    assert.ok(codes.length > 25);
    for (const c of new Set(codes)) assert.ok(messages.orderImport.issue[c], c);
    for (const c of ["sku_deleted", "sku_ambiguous", "unknown_sku", "insufficient_stock", "insufficient_unexpired_stock", "expired_stock_only"]) assert.ok(messages.orderImport.issue[c], c);
  });
});
