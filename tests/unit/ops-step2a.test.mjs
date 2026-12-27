import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { redactAuditValue, stripRestrictedFields } from "../../lib/audit/redact.ts";
import { componentsCost, costBreakdown, EXTRA_COST_MAX_LINES } from "../../lib/catalog/cost-math.ts";
import { CATALOG_IMPORT_HEADERS, catalogRowType, parseCatalogImport, toRpcRows } from "../../lib/catalog/csv-import.ts";
import { toProductDTO } from "../../lib/catalog/dto.ts";
import { defaultExtraCostsSchema, productCreateSchema, productListFiltersSchema, productUpdateSchema } from "../../lib/catalog/schemas.ts";
import { suggestBuy } from "../../lib/inventory/buying-list.ts";
import { evaluateOrderImport } from "../../lib/orders/csv-import.ts";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const codes = (schema, input) => {
  const r = schema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}:${i.message}`);
};
const base = { sku: "A-1", name: "Soap" };
const line = (over) => ({ label: "Shipping", basis: "percent", value: "8", ...over });

describe("full cost", () => {
  it("item: 100.00 + 8% + 3.00 = 111.00", () => {
    const b = costBreakdown("100.00", [line(), line({ label: "Packing", basis: "amount", value: "3.00" })]);
    assert.deepEqual(b, { base: "100.0000", extras: ["8.0000", "3.0000"], extraTotal: "11.0000", total: "111.0000" });
  });
  it("Product: 2 x 111.00 + 1 x 12.00 + 3.00 = 237.00", () => {
    const parts = componentsCost([{ cost: "111.0000", quantity: "2" }, { cost: "12", quantity: "1" }]);
    assert.equal(parts, "234.0000");
    assert.equal(costBreakdown(parts, [line({ basis: "amount", value: "3" })]).total, "237.0000");
  });
  it("percentages never compound, whatever the order", () => {
    const amount = line({ basis: "amount", value: "50" });
    const ten = line({ value: "10" });
    assert.equal(costBreakdown("200", [ten, ten, amount]).total, "290.0000");
    assert.equal(costBreakdown("200", [amount, ten, ten]).total, "290.0000");
  });
  it("rounds each line half up to 4 decimals, without float drift", () => {
    // 0.0333 x 50% = 0.01665 -> 0.0167 per line.
    assert.deepEqual(costBreakdown("0.0333", [line({ value: "50" }), line({ value: "50" })]).extras, ["0.0167", "0.0167"]);
    assert.equal(costBreakdown("0.1", [line({ basis: "amount", value: "0.2" })]).total, "0.3000");
    assert.equal(costBreakdown("9999999999.9999", [line({ value: "33.3333" })]).extraTotal, "3333330000.0000");
  });
  it("an unknown cost stays unknown", () => {
    assert.equal(costBreakdown(null, [line()]), null);
    assert.equal(componentsCost([{ cost: "111", quantity: "2" }, { cost: null, quantity: "1" }]), null);
  });
});

describe("item type rules", () => {
  it("services hold no stock; service settings belong to services", () => {
    const svc = productCreateSchema.parse({ ...base, itemKind: "service", isTransportService: true, serviceTaxMode: "same_as_goods" });
    assert.equal(svc.trackInventory, false);
    assert.deepEqual(codes(productCreateSchema, { ...base, itemKind: "service", trackExpiry: true }), ["trackExpiry:service_holds_no_stock"]);
    assert.deepEqual(codes(productCreateSchema, { ...base, isTransportService: true }), ["isTransportService:service_only"]);
    assert.deepEqual(codes(productCreateSchema, { ...base, itemKind: "associated", serviceTaxMode: "same_as_goods" }), ["serviceTaxMode:service_only"]);
  });
  it("associated items may or may not be counted", () => {
    for (const trackInventory of [true, false]) assert.equal(productCreateSchema.parse({ ...base, itemKind: "associated", trackInventory }).trackInventory, trackInventory);
  });
  it("a Product is goods and its cost is not typed in", () => {
    const product = { ...base, isBundle: true, bundleItems: [{ componentProductId: id(1), quantity: "2" }] };
    assert.deepEqual(codes(productCreateSchema, product), []);
    assert.deepEqual(codes(productCreateSchema, { ...product, itemKind: "service" }), ["itemKind:product_is_goods"]);
    assert.deepEqual(codes(productCreateSchema, { ...product, purchaseCost: "10" }), ["purchaseCost:product_cost_calculated"]);
  });
  it("old callers: nothing about types means a plain selling item; an update that leaves them out changes nothing", () => {
    const c = productCreateSchema.parse({ ...base, costPrice: "10" });
    assert.deepEqual([c.itemKind, c.isTransportService, c.serviceTaxMode, c.extraCosts, c.purchaseCost], ["goods", false, "standard", [], undefined]);
    const u = productUpdateSchema.parse({ ...base, productId: id(1), expectedUpdatedAt: "2026-01-01T00:00:00Z" });
    assert.deepEqual([u.itemKind, u.isTransportService, u.serviceTaxMode, u.extraCosts, u.purchaseCost], [undefined, undefined, undefined, undefined, undefined]);
  });
  it("extra costs: limits, order, unknown filters refused", () => {
    const lines = productCreateSchema.parse({ ...base, extraCosts: [line(), line({ basis: "amount", value: "3" }), line({ sortOrder: 9 })] }).extraCosts;
    assert.deepEqual(lines.map((l) => l.sortOrder), [0, 1, 9]);
    const many = (n) => Array.from({ length: n }, () => line());
    assert.deepEqual(codes(productCreateSchema, { ...base, extraCosts: many(EXTRA_COST_MAX_LINES) }), []);
    assert.deepEqual(codes(productCreateSchema, { ...base, extraCosts: many(EXTRA_COST_MAX_LINES + 1) }), ["extraCosts:too_many"]);
    assert.deepEqual(codes(defaultExtraCostsSchema, { lines: many(EXTRA_COST_MAX_LINES + 1), expectedUpdatedAt: null }), ["lines:too_many"]);
    assert.deepEqual(codes(productCreateSchema, { ...base, extraCosts: [line({ value: "1000.01" })] }), ["extraCosts.0.value:percent_too_high"]);
    assert.deepEqual(codes(productCreateSchema, { ...base, extraCosts: [line({ value: "-1" })] }), ["extraCosts.0.value:invalid_decimal"]);
    assert.deepEqual(codes(productCreateSchema, { ...base, extraCosts: [line({ label: " " })] }), ["extraCosts.0.label:required"]);
    assert.equal(productCreateSchema.safeParse({ ...base, extraCosts: [line({ basis: "tax" })] }).success, false);
    assert.equal(productListFiltersSchema.safeParse({ section: "bundles" }).success, false);
    assert.deepEqual(productListFiltersSchema.parse({ section: "items", itemKind: "service" }).itemKind, "service");
  });
});

describe("CSV type column", () => {
  const parse = (...lines) => parseCatalogImport(["sku,name,selling_price,bundle_items,type", ...lines].join("\n"));
  it("reads the four types, ignoring capitals; blank stays blank for the database to decide", () => {
    const out = parse("A,A,1,,Selling", "B,B,,,associated", "C,C,1,,SERVICE", "D,D,1,A:1,product", "E,E,1,,", "F,F,1,A:1,");
    assert.deepEqual(out.invalid, []);
    assert.deepEqual(toRpcRows(out.rows).map((r) => r.type), ["selling", "associated", "service", "product", null, null]);
  });
  it("another word is an error on the row", () => {
    assert.deepEqual(parse("A,A,1,,combo").invalid[0].errors, [{ field: "type", code: "invalid_type" }]);
  });
  it("files without the column still read, and it is the last one", () => {
    assert.equal(parseCatalogImport("sku,name,selling_price\nA,A,1").rows[0].type, null);
    assert.equal(CATALOG_IMPORT_HEADERS.at(-1), "type");
  });
  it("exports use the same words", () => {
    assert.deepEqual([catalogRowType(true, "goods"), catalogRowType(false, "goods"), catalogRowType(false, "associated"), catalogRowType(false, "service")], ["product", "selling", "associated", "service"]);
  });
});

describe("costs stay hidden", () => {
  const values = { sku: "A", purchase_cost: "1", purchaseCost: "1", extra_costs: [{ label: "Freight in", basis: "amount", value: "1" }], extraCosts: [], extra_cost: "1", cost_breakdown: {}, costBreakdown: {}, cost_price: "2", item_kind: "goods" };
  it("history and the action log drop every cost name for other roles", () => {
    assert.deepEqual(stripRestrictedFields(values, true), { sku: "A", item_kind: "goods" });
    assert.deepEqual(stripRestrictedFields({ nested: [values] }, true), { nested: [{ sku: "A", item_kind: "goods" }] });
    assert.deepEqual(stripRestrictedFields(values, false), values);
    assert.deepEqual(redactAuditValue(values), values);
  });
  it("the restricted product has no cost key at all", () => {
    const row = { id: id(1), sku: "A", variant_attributes: {}, item_kind: "goods", cost_price: "111", purchase_cost: "100", component_cost: null, extra_cost: "11", extra_costs: [line({ sortOrder: 0 })], margin_pct: "5", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
    const hidden = toProductDTO(row, false);
    assert.deepEqual(Object.keys(hidden).filter((k) => /cost|margin/i.test(k)), ["costVisible"]);
    const staff = toProductDTO(row, true);
    assert.deepEqual([staff.purchaseCost, staff.extraCost, staff.costPrice, staff.extraCosts.length], ["100", "11", "111", 1]);
  });
});

describe("where associated items count", () => {
  it("order files refuse them by name", () => {
    const products = [{ id: id(1), sku: "BOX", deleted: false, isBundle: false, isAssociated: true, trackInventory: true, components: [] }];
    const out = evaluateOrderImport({ orders: [{ ref: "1", rows: [1], lines: [{ row: 1, sku: "BOX", quantity: "1" }] }], products, stock: new Map(), existingRefs: new Set(), confirm: true });
    assert.deepEqual(out.errors, [{ row: 1, field: "sku", code: "associated_item" }]);
    assert.equal(out.products.size, 0);
  });
  it("buying list: boxes that open orders will use up count against the stock", () => {
    const f = { mode: "keep_in_stock", demandQty: "0", packingDemandQty: "8", reservedQty: "0", availableQty: "10", onOrderQty: "0", draftQty: "0", reorderPoint: "5", reorderQty: null };
    assert.equal(suggestBuy(f), "3.0000");
    assert.equal(suggestBuy({ ...f, packingDemandQty: "5" }), "0.0000");
  });
});

describe("messages", () => {
  const messages = JSON.parse(readFileSync(new URL("../../messages/en.json", import.meta.url), "utf8"));
  it("every new refusal has a sentence", () => {
    const sql = readFileSync(new URL("../../supabase/migrations/20260109000040_ops_step2_items_services_costs.sql", import.meta.url), "utf8");
    const locks = [...sql.matchAll(/v_block := '(\w+)'/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(locks)].sort(), Object.keys(messages.errors.itemTypeLocked).sort());
    for (const key of ["associated_item", "service_item", "selling_item_required"]) assert.ok(messages.errors.detail[key], key);
    for (const [, code] of sql.matchAll(/'code', '(\w+)'/g)) assert.ok(messages.catalog.import.rowErrors[code], code);
    assert.ok(messages.catalog.import.rowWarnings.bundle_cost_calculated);
    assert.ok(messages.errors.item_type_locked && messages.errors.item_type_not_allowed);
  });
});
