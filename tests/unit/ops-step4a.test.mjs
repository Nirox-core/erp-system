// Ops Step 4A: services taxed like the goods, transport charges, GST changes without a reason (pure parts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { evaluateMargin } from "../../lib/crm/margin-core.ts";
import { applyDiscounts, DiscountError } from "../../lib/crm/price-core.ts";
import { gstr1Hsn } from "../../lib/exports/accounting.ts";
import { spreadCartDiscount } from "../../lib/orders/cart-discount.ts";
import { ORDER_IMPORT_MAX_LINES, parseOrderImport } from "../../lib/orders/csv-import.ts";
import { highestGoodsTax, isServiceLine, priceDocument, PricingError, taxNotesForAudit } from "../../lib/orders/pricing-core.ts";
import { computeDocumentTax } from "../../lib/tax/engine.ts";

const profile = (over = {}, config = {}) => ({
  regime: "IN_GST", pricesIncludeTax: false, sellerCountry: "IN", ...over,
  config: { home_region: "27", default_rate: "18", rates: { GST0: "0", GST5: "5", GST12: "12", GST40: "40" }, ...config },
});
const product = (id, over = {}) => [id, { id, sku: id, name: id, hsnSac: null, uom: "ea", sellingPrice: "100", taxCode: null, itemKind: "goods", isTransportService: false, serviceTaxMode: "standard", ...over }];
const PRODUCTS = new Map([
  product("five", { taxCode: "gst5" }), product("forty", { taxCode: "GST40" }), product("plain"), product("old", { taxCode: "OLDVAT" }),
  product("van", { itemKind: "service", isTransportService: true, serviceTaxMode: "same_as_goods", sellingPrice: "0" }),
  product("van12", { itemKind: "service", isTransportService: true, serviceTaxMode: "same_as_goods", taxCode: "GST12", sellingPrice: "0" }),
  product("wrap", { itemKind: "service", taxCode: "GST12", sellingPrice: "0" }),
]);
const line = (productId, unitPrice, over = {}) => ({ productId, description: null, quantity: "1", unitPrice, hsnSac: null, taxCode: null, taxReason: null, ...over });
const price = (lines, over = {}) =>
  priceDocument({ profile: profile(), context: { currency: "INR", placeOfSupply: "27" }, products: PRODUCTS, allowPriceOverride: true, allowTaxOverride: true, ...over, lines });
const taxes = (doc) => doc.lines.map((l) => [l.tax_code, l.tax_rate, l.tax_note?.kind ?? null]);
const code = (fn) => {
  try {
    fn();
    return "no error";
  } catch (err) {
    assert.ok(err instanceof PricingError, String(err));
    return err.code;
  }
};

describe("services taxed like the goods", () => {
  it("goods 1,000 at 5% plus transport 100 is 1,155.00", () => {
    const d = price([line("five", "1000"), line("van", "100")]);
    assert.deepEqual([d.totals.subtotal, d.totals.tax_total, d.totals.grand_total], ["1100", "55", "1155"]);
    assert.deepEqual(taxes(d), [["GST5", "5", null], ["GST5", "5", null]]);
    assert.deepEqual(d.lines[1].tax_components.map((c) => [c.code, c.amount]), [["CGST", "2.5"], ["SGST", "2.5"]]);
  });
  it("mixed goods: the highest rate, wherever the lines stand", () => {
    for (const lines of [[line("van", "100"), line("five", "10"), line("forty", "10")], [line("forty", "10"), line("van", "100"), line("five", "10")]]) {
      const van = price(lines).lines.find((l) => l.product_id === "van");
      assert.deepEqual([van.tax_code, van.tax_rate, van.tax_amount], ["GST40", "40", "40"]);
    }
  });
  it("follows a changed goods line, the default rate and an unknown code's default rate", () => {
    assert.deepEqual(taxes(price([line("five", "10", { taxCode: "GST40" }), line("van", "10")]))[1], ["GST40", "40", null]);
    assert.deepEqual(taxes(price([line("plain", "10"), line("van", "10")]))[1], [null, "18", null]);
    assert.deepEqual(taxes(price([line("old", "10"), line("van", "10")])), [["OLDVAT", "18", "fallback"], [null, "18", null]]);
  });
  it("only services: its own code, else the default rate; other services do not count as goods", () => {
    assert.deepEqual(taxes(price([line("van", "10")])), [[null, "18", null]]);
    assert.deepEqual(taxes(price([line("van12", "10"), line("wrap", "5")])), [["GST12", "12", null], ["GST12", "12", null]]);
    assert.deepEqual(taxes(price([line("five", "10"), line("wrap", "5"), line("van12", "10")]))[2], ["GST5", "5", null]);
    const sac = { productId: null, description: "Loading", hsnSac: "9967", taxCode: "GST40" };
    assert.deepEqual(taxes(price([line("five", "10"), line(null, "5", sac), line("van", "10")]))[2], ["GST5", "5", null], "a typed-in service is no goods either");
  });
  it("a manager's own code wins and records what it replaced", () => {
    const d = price([line("five", "10"), line("van12", "10", { taxCode: "gst40" })]);
    assert.deepEqual(d.lines[1].tax_note, { kind: "override", reason: null, from_code: "GST5", from_rate: "5" });
    assert.deepEqual(taxNotesForAudit(d.lines), [{ line_no: 2, kind: "override", tax_code: "GST40", tax_rate: "40", old_tax_code: "GST5", old_tax_rate: "5" }]);
  });
  it("tax-inclusive prices keep what the buyer pays", () => {
    const d = price([line("five", "1050"), line("van", "105")], { profile: profile({ pricesIncludeTax: true }) });
    assert.deepEqual([d.totals.subtotal, d.totals.tax_total, d.totals.grand_total], ["1100", "55", "1155"]);
  });
  it("export, reverse charge and an exempt buyer pay nothing", () => {
    const lines = [line("five", "1000"), line("van", "100"), line("five", "10", { taxCode: "GST40" })];
    for (const over of [
      { context: { currency: "INR", buyerCountry: "US" } }, { context: { currency: "INR", placeOfSupply: "29", reverseCharge: true } }, { resolver: () => [] },
    ]) {
      const d = price(lines, over);
      assert.deepEqual([d.totals.tax_total, d.lines[1].tax_rate, d.lines[1].tax_note, d.lines[2].tax_note.from_rate], ["0", "0", null, "0"]);
    }
  });
  it("VAT follows the goods too; regimes without codes keep their one rate", () => {
    const vat = price([line("five", "100"), line("van", "10")], { profile: profile({ regime: "UK_VAT", sellerCountry: "GB" }), context: { currency: "GBP" } });
    assert.deepEqual(taxes(vat)[1], ["GST5", "5", null]);
    const us = price([line("five", "100"), line("van", "10")], { profile: profile({ regime: "US_SALES_TAX", sellerCountry: "US" }, { default_rate: "8" }), context: { currency: "USD" } });
    assert.deepEqual(us.lines.map((l) => l.tax_rate), ["8", "8"]);
  });
  it("a stored rate wins over today's rate of the code", () => {
    const r = computeDocumentTax(profile(), { currency: "INR", placeOfSupply: "27" }, [{ quantity: "1", unitPrice: "100", taxCode: "GONE", rate: "12.0000" }]);
    assert.deepEqual([r.lines[0].tax_rate, r.unknownTaxCodes], ["12", []]);
  });
  it("picks the first line at the highest rate", () => {
    assert.equal(highestGoodsTax([{ service: true, rate: "40" }]), null);
    assert.equal(highestGoodsTax([{ service: false, rate: "5.0000", n: 1 }, { service: false, rate: "18", n: 2 }, { service: false, rate: "18.0", n: 3 }]).n, 2);
    assert.deepEqual([isServiceLine("goods", "9965"), isServiceLine(null, "9965"), isServiceLine(null, null)], [false, true, false]);
  });
});

describe("who may type a price", () => {
  const rep = { allowPriceOverride: false, allowTaxOverride: false };
  it("a sales rep prices a service, never goods, a discount or a tax code", () => {
    assert.equal(price([line("five", undefined), line("van", "80")], rep).lines[1].unit_price, "80");
    assert.equal(code(() => price([line("five", "99")], rep)), "price_override");
    assert.equal(code(() => price([line("van", "80", { discount: "1" })], rep)), "price_override");
    assert.equal(code(() => price([line("van", "80", { taxCode: "GST5" })], rep)), "tax_override");
    assert.equal(code(() => price([line(null, "80", { description: "Fee" })], rep)), "price_override");
  });
  it("a service without a cost never needs a margin approval", () => {
    const row = { productId: "van", quantity: "1", taxableValue: "10", taxRate: "18", costPrice: null, catalogPrice: "50", service: true };
    const run = (l) => evaluateMargin({ lines: [l], rate: "1", minMarginPct: "10", pricesIncludeTax: false }).status;
    assert.deepEqual([run(row), run({ ...row, catalogPrice: null }), run({ ...row, service: false }), run({ ...row, costPrice: "10" })], ["ok", "ok", "below_floor", "below_floor"]);
  });
});

describe("cart discounts leave transport alone", () => {
  const goods = { quantity: "1", unitPrice: "100", discount: "0" };
  const van = { quantity: "1", unitPrice: "50", discount: "0", isTransportService: true };
  it("quotation", () => {
    const lines = [{ quantity: "1", unitPrice: "100" }, { quantity: "1", unitPrice: "50", excluded: true }, { quantity: "1", unitPrice: "200" }];
    assert.deepEqual(applyDiscounts(lines, { type: "percent", value: "10" }, "INR"), ["10.00", "0.00", "20.00"]);
    assert.deepEqual(applyDiscounts(lines, { type: "amount", value: "300" }, "INR"), ["100.00", "0.00", "200.00"]);
    assert.throws(() => applyDiscounts(lines, { type: "amount", value: "300.01" }, "INR"), DiscountError, "the transport charge is no room for a discount");
    assert.deepEqual(applyDiscounts([{ ...lines[1], discount: { type: "amount", value: "5" } }], undefined, "INR"), ["5.00"], "its own discount still counts");
  });
  it("POS, transport first, last and alone", () => {
    assert.deepEqual(spreadCartDiscount([goods, van], "10", 2), ["10", "0"]);
    assert.deepEqual(spreadCartDiscount([van, goods, { ...goods, unitPrice: "200", discount: "1" }], "10", 2), ["0", "3.33", "7.67"]);
    assert.deepEqual(spreadCartDiscount([van], "10", 2), ["0"]);
    assert.deepEqual(spreadCartDiscount([{ ...goods, unitPrice: "" }, van], "10", 2), ["10", "0"]);
    assert.deepEqual(spreadCartDiscount([goods, van], "abc", 2), ["0", "0"]);
  });
});

describe("Amazon shipping price", () => {
  const H = "order-id,order-item-id,sku,quantity-purchased,item-price,shipping-price,ship-promotion-discount";
  const read = (...rows) => parseOrderImport([H, ...rows].join("\n"), "amazon", "2026-12-24");
  it("adds up the rows of an order, less the shipping discount", () => {
    const r = read("A1,1,X,1,100,40.00,", "A1,2,Y,1,50,₹10.50,5", "A2,3,X,1,100,0.00,", "A3,4,X,1,100,40,40", "A4,5,X,1,100,,");
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.orders.map((o) => o.shippingFee), ["45.5", null, null, null]);
    assert.ok(r.warnings.every((w) => w.field !== "shipping_fee"));
  });
  it("refuses what is not an amount, or too much", () => {
    assert.deepEqual(read("A1,1,X,1,100,free,").errors.map((e) => [e.field, e.code]), [["shipping_fee", "invalid_decimal"]]);
    assert.deepEqual(read("A1,1,X,1,100,99999999,").errors.map((e) => [e.field, e.code]), [["shipping_fee", "amount_too_large"]]);
  });
  it("the charge counts towards the 200 lines of an order", () => {
    const rows = (n, fee) => Array.from({ length: n }, (_, i) => `A1,${i},X${i},1,10,${i === 0 ? fee : ""},`);
    assert.deepEqual(read(...rows(ORDER_IMPORT_MAX_LINES, "")).errors, []);
    assert.deepEqual(read(...rows(ORDER_IMPORT_MAX_LINES, "5")).errors.map((e) => e.code), ["too_many_lines"]);
  });
});

describe("GSTR-1 table 12", () => {
  it("a SAC row has no unit and no quantity, and its money still adds up", () => {
    const l = (hsnSac, taxable, quantity) => ({
      description: hsnSac, hsnSac, uom: "ea", quantity, taxRate: "5", taxableValue: taxable, taxAmount: String(Number(taxable) * 0.05), lineTotal: String(Number(taxable) * 1.05),
      components: [{ code: "CGST", rate: "2.5", amount: String(Number(taxable) * 0.025) }, { code: "SGST", rate: "2.5", amount: String(Number(taxable) * 0.025) }],
    });
    const doc = {
      docType: "invoice", invoiceType: "tax_invoice", source: "erp", number: "INV-1", status: "issued", issuedAt: "2026-12-01T10:00:00Z", currency: "INR", baseCurrency: "INR", rate: 10n ** 10n,
      exchangeRate: null, taxRegime: "IN_GST", supplyType: "intra_state", placeOfSupply: "27", grandTotal: "1155", buyer: {}, lines: [l("6109", "1000", "4"), l("9965", "100", "1")],
    };
    const rows = gstr1Hsn([doc], "b2c").trim().split("\r\n").slice(1).map((r) => r.split(","));
    assert.deepEqual(rows.map((r) => [r[0], r[2], Number(r[3]), Number(r[4]), Number(r[6]), Number(r[8]), Number(r[9])]), [
      ["6109", "NOS-NUMBERS", 4, 1050, 1000, 25, 25], ["9965", "NA", 0, 105, 100, 2.5, 2.5],
    ]);
  });
});
