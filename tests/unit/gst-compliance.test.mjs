/** Stage 2: GST split matrix, GSTR-1 tables 8 / 12 / 13, e-way bill JSON, Indian financial year. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { SandboxMarketplaceAdapter } from "../../adapters/marketplace/sandbox.ts";
import { buildAccountingExport, GstCurrencyError, gstr1Docs } from "../../lib/exports/accounting.ts";
import { formatUnits, parseUnits, sumUnits } from "../../lib/money/decimal.ts";
import { computeDocumentTax } from "../../lib/tax/engine.ts";
import { buildEwayBill, consignmentValueInr, ewayBillBlock, ewayBillNeed, gstStateCode } from "../../lib/tax/eway-bill.ts";
import { fyPrefixReminder, indianFyLabel, indianFyStart, suggestFyPrefix } from "../../lib/tax/indian-fy.ts";
import { mergeRateCategories, readTaxRates, taxRatesUpdateSchema } from "../../lib/tax/rates.ts";

const TAX = (inclusive) => ({
  regime: "IN_GST",
  pricesIncludeTax: inclusive,
  sellerCountry: "IN",
  config: { home_region: "27", default_rate: "18", rates: { GST5: "5", GST12: "12", GST40: "40", "GST2.5": "2.5", ZERO: "0" } },
});
const sumOf = (line, code) => sumUnits(line.tax_components.filter((c) => c.code === code).map((c) => parseUnits(c.amount)));

// ---------------------------------------------------------------------------
// Intra-state vs inter-state
// ---------------------------------------------------------------------------
test("intra-state: CGST and SGST are equal to the paisa on every price, inclusive or not; never IGST", () => {
  for (const inclusive of [true, false]) {
    for (const taxCode of [null, "GST5", "GST12", "GST40", "GST2.5"]) {
      for (let paise = 1; paise <= 4000; paise += 7) {
        const unitPrice = formatUnits(BigInt(paise) * 100n);
        const { lines, supplyType } = computeDocumentTax(TAX(inclusive), { currency: "INR", placeOfSupply: "27" }, [{ quantity: "3", unitPrice, taxCode }]);
        const [l] = lines;
        const label = `${unitPrice} ${taxCode} ${inclusive}`;
        assert.equal(supplyType, "intra_state");
        assert.equal(sumOf(l, "CGST"), sumOf(l, "SGST"), label);
        assert.equal(sumOf(l, "IGST"), 0n);
        assert.equal(sumOf(l, "CGST") + sumOf(l, "SGST"), parseUnits(l.tax_amount), label);
        assert.equal(parseUnits(l.taxable_value) + parseUnits(l.tax_amount), parseUnits(l.line_total));
        if (inclusive) assert.equal(parseUnits(l.line_total), 3n * parseUnits(unitPrice), `buyer pays the marked price: ${label}`);
        // app.doc_validate_lines allows one paisa per component.
        const drift = parseUnits(l.tax_amount) * 1000000n - parseUnits(l.taxable_value) * parseUnits(l.tax_rate);
        assert.ok((drift < 0n ? -drift : drift) <= 200n * 1000000n, label);
      }
    }
  }
});

test("inter-state: the whole tax is IGST; the same sale costs the buyer the same in both cases", () => {
  for (const inclusive of [true, false]) {
    const line = { quantity: "2", unitPrice: "399.99", taxCode: "GST5" };
    const far = computeDocumentTax(TAX(inclusive), { currency: "INR", placeOfSupply: "29" }, [line]);
    assert.equal(far.supplyType, "inter_state");
    assert.deepEqual(far.lines[0].tax_components.map((c) => [c.code, c.rate]), [["IGST", "5"]]);
    assert.equal(far.lines[0].tax_components[0].amount, far.totals.tax_total);
    if (inclusive) {
      const home = computeDocumentTax(TAX(true), { currency: "INR", placeOfSupply: "27" }, [line]);
      assert.equal(home.totals.grand_total, far.totals.grand_total);
    }
  }
});

const order = (adapter, o) => ({
  externalOrderId: o.externalOrderId,
  currency: o.currency,
  shipRegion: o.shippingAddress.region,
  sellerState: "27",
  lines: o.lines.map((l) => ({ ...l, name: "Tee", hsnSac: "6109", uom: "ea" })),
});

test("sandbox marketplace documents cover intra, inter, B2B, B2C and every 0% kind, and always add up", async () => {
  const adapter = new SandboxMarketplaceAdapter("amazon_in", "IN", "conn-gst");
  const seen = new Set();
  for (let page = 0; page < 8; page += 1) {
    const feed = await adapter.fetchOrders({ since: "2026-01-01T00:00:00Z", cursor: `sbx:${page}`, sandboxSkus: [{ externalSku: "A", price: "399.01" }] });
    for (const o of feed.data.orders.slice(0, 2)) {
      const input = { externalOrderIds: [o.externalOrderId], sandboxOrder: order(adapter, o) };
      const [inv] = (await adapter.fetchInvoices(input)).data;
      const [note] = (await adapter.fetchCreditNotes(input)).data;
      assert.deepEqual([note.tax, note.lines, note.grandTotal], [inv.tax, inv.lines, inv.grandTotal], "a full credit note mirrors its invoice");
      const [l] = inv.lines;
      const intra = inv.tax.supplyType === "intra_state";
      assert.equal(intra, inv.tax.placeOfSupply === "27");
      assert.equal(l.cgstAmount, l.sgstAmount);
      assert.equal(parseUnits(intra ? l.igstAmount : l.cgstAmount), 0n);
      assert.equal(parseUnits(l.taxableValue) + parseUnits(l.cgstAmount) + parseUnits(l.sgstAmount) + parseUnits(l.igstAmount), parseUnits(l.lineTotal));
      assert.equal(parseUnits(inv.grandTotal), parseUnits(o.totals.grandTotal), "the invoice is for what the buyer paid");
      seen.add(`${inv.tax.supplyType}|${inv.tax.buyerGstin ? "b2b" : "b2c"}|${l.taxCategory}`);
    }
  }
  assert.deepEqual([...seen].sort(), [
    "inter_state|b2b|non_gst", "inter_state|b2b|taxable", "inter_state|b2c|exempt", "inter_state|b2c|taxable",
    "intra_state|b2b|exempt", "intra_state|b2b|taxable", "intra_state|b2c|nil_rated", "intra_state|b2c|taxable",
  ]);
  const abroad = await new SandboxMarketplaceAdapter("amazon_na", "US", "c").fetchInvoices({ externalOrderIds: ["X"], sandboxOrder: null });
  assert.equal(abroad.data[0].lines, undefined);
});

// ---------------------------------------------------------------------------
// GSTR-1 tables 8, 12, 13
// ---------------------------------------------------------------------------
const GSTIN = "27AAPFU0939F1ZV";
const taxed = (over = {}) => ({
  description: "Tee", sku: "T", hsnSac: "6109", uom: "ea", quantity: "2", unitPrice: "100", discount: "0", taxableValue: "200", taxRate: "18",
  taxAmount: "36", lineTotal: "236", taxCategory: "taxable",
  components: [{ code: "CGST", rate: "9", amount: "18" }, { code: "SGST", rate: "9", amount: "18" }], ...over,
});
const zero = (taxCategory, value = "100", over = {}) =>
  taxed({ taxableValue: value, lineTotal: value, taxRate: "0", taxAmount: "0", components: [], taxCategory, ...over });
const doc = (over = {}) => ({
  docType: "invoice", number: "INV-1", invoiceType: "tax_invoice", date: "2026-04-05", dueDate: null, status: "issued", source: "erp", channel: null,
  buyerName: "Acme", buyerTaxId: null, placeOfSupply: "27", supplyType: "intra_state", reverseCharge: false, taxRegime: "IN_GST", currency: "INR",
  baseCurrency: "INR", exchangeRate: null, subtotal: "200", taxTotal: "36", grandTotal: "236", baseGrandTotal: null, againstNumber: null,
  againstTotal: null, lines: [taxed()], ...over,
});
const note = (over = {}) => doc({ docType: "credit_note", invoiceType: "credit_note", number: "CN-1", againstNumber: "INV-1", againstTotal: "236", ...over });
const rows = (kind, docs) => buildAccountingExport(kind, "generic", docs).trim().split("\r\n").slice(1).map((r) => r.split(","));
const FAR = { supplyType: "inter_state", placeOfSupply: "29" };

test("table 12: registered and unregistered buyers never share a sheet; credit notes reduce their own", () => {
  const igst = taxed({ components: [{ code: "IGST", rate: "18", amount: "36" }] });
  const docs = [
    doc({ buyerTaxId: GSTIN }), doc(), doc({ ...FAR, lines: [igst] }),
    note({ buyerTaxId: GSTIN, lines: [taxed({ quantity: "1", taxableValue: "100", taxAmount: "18", lineTotal: "118",
      components: [{ code: "CGST", rate: "9", amount: "9" }, { code: "SGST", rate: "9", amount: "9" }] })] }),
    doc({ buyerTaxId: "not-a-gstin" }),
  ];
  assert.deepEqual(rows("gstr1_hsn_b2b", docs), [["6109", "Tee", "NOS-NUMBERS", "1", "118.00", "18", "100.00", "0.00", "9.00", "9.00", "0.00"]]);
  assert.deepEqual(rows("gstr1_hsn_b2c", docs), [["6109", "Tee", "NOS-NUMBERS", "6", "708.00", "18", "600.00", "36.00", "36.00", "36.00", "0.00"]]);
  const sorted = rows("gstr1_hsn_b2c", [doc({ lines: ["40", "5", "18", "12"].map((taxRate) => taxed({ taxRate })) })]).map((r) => r[5]);
  assert.deepEqual(sorted, ["5", "12", "18", "40"]);
});

test("table 8: four buckets, net of credit notes, and nothing also reported as a taxable supply", () => {
  const docs = [
    doc({ lines: [taxed(), zero("nil_rated", "10")] }),
    doc({ buyerTaxId: GSTIN, lines: [zero("exempt", "20"), zero("non_gst", "5")] }),
    doc({ ...FAR, lines: [zero("exempt", "40")], grandTotal: "150000" }),
    doc({ ...FAR, buyerTaxId: GSTIN, lines: [zero("nil_rated", "80")] }),
    note({ ...FAR, buyerTaxId: GSTIN, lines: [zero("nil_rated", "30")] }),
    note({ ...FAR, lines: [zero("exempt", "15")], againstTotal: "150000" }),
    doc({ status: "void", lines: [zero("nil_rated", "999")] }),
  ];
  assert.deepEqual(rows("gstr1_nil", docs), [
    ["Inter-State supplies to registered persons", "50.00", "0.00", "0.00"],
    ["Intra-State supplies to registered persons", "0.00", "20.00", "5.00"],
    ["Inter-State supplies to unregistered persons", "0.00", "25.00", "0.00"],
    ["Intra-State supplies to unregistered persons", "10.00", "0.00", "0.00"],
  ]);
  for (const kind of ["gstr1_b2b", "gstr1_b2cl", "gstr1_cdnr", "gstr1_cdnur"]) assert.deepEqual(rows(kind, docs), [], kind);
  assert.deepEqual(rows("gstr1_b2cs", docs), [["OE", "27-Maharashtra", "18", "", "200.00", "0.00", ""]]);
});

test("table 8: an unclassified 0% line is nil-rated; zero-rated exports and reverse charge stay where they were", () => {
  const plain = zero(null, "7");
  assert.equal(rows("gstr1_nil", [doc({ lines: [plain] })])[3][1], "7.00");
  const abroad = note({ supplyType: "export", placeOfSupply: null, lines: [zero("taxable", "7")] });
  assert.ok(rows("gstr1_nil", [abroad]).flat().every((c) => !/^-?[1-9]/.test(c)));
  assert.equal(rows("gstr1_cdnur", [abroad])[0][0], "EXPWOP");
  const reverse = doc({ buyerTaxId: GSTIN, reverseCharge: true, lines: [plain] });
  assert.equal(rows("gstr1_b2b", [reverse])[0][6], "Y");
  assert.equal(rows("gstr1_nil", [reverse])[1][1], "0.00");
  const usd = { currency: "USD", exchangeRate: "83.1234567891" };
  assert.equal(rows("gstr1_nil", [doc({ ...usd, lines: [zero("exempt", "100")] })])[3][2], "8312.35");
  assert.throws(() => rows("gstr1_nil", [doc({ currency: "USD", baseCurrency: "INR", lines: [plain] })]), GstCurrencyError);
});

test("table 13: one row per series, cancelled numbers counted, text cells safe", () => {
  const csv = gstr1Docs([
    { nature: "credit_note", prefix: "CN-", fromNumber: "CN-000001", toNumber: "CN-000002", total: 2, cancelled: 0 },
    { nature: "invoice", prefix: "POS-", fromNumber: "POS-000004", toNumber: "POS-000009", total: 6, cancelled: 1 },
    { nature: "invoice", prefix: "-INV", fromNumber: "-INV1", toNumber: "-INV3", total: 3, cancelled: 3 },
  ]);
  const [head, ...body] = csv.trim().split("\r\n");
  assert.equal(head, "Nature of Document,Series Prefix,Sr. No. From,Sr. No. To,Total Number,Cancelled,Net Issued");
  assert.equal(body[0], "Invoices for outward supply,'-INV,'-INV1,'-INV3,3,3,0");
  assert.equal(body[1], "Invoices for outward supply,POS-,POS-000004,POS-000009,6,1,5");
  assert.equal(body[2], "Credit Note,CN-,CN-000001,CN-000002,2,0,2");
});

test("0% codes: a category needs rate 0, survives a save that does not mention it and goes when the rate changes", () => {
  const base = { expectedUpdatedAt: "2026-01-01T00:00:00Z", defaultRate: "18" };
  assert.equal(taxRatesUpdateSchema.safeParse({ ...base, codes: [{ code: "MILK", rate: "0", category: "exempt" }] }).success, true);
  assert.equal(taxRatesUpdateSchema.safeParse({ ...base, codes: [{ code: "MILK", rate: "5", category: "exempt" }] }).success, false);
  const before = readTaxRates({ rates: { Milk: "0", GST5: "5" }, rate_categories: { milk: "exempt", GST5: "bogus" } }).codes;
  assert.deepEqual(before, [{ code: "Milk", rate: "0", category: "exempt" }, { code: "GST5", rate: "5" }]);
  assert.deepEqual(mergeRateCategories(before, [{ code: "MILK", rate: "0" }]), { MILK: "exempt" });
  assert.deepEqual(mergeRateCategories(before, [{ code: "MILK", rate: "0", category: "non_gst" }]), { MILK: "non_gst" });
  assert.deepEqual(mergeRateCategories(before, [{ code: "MILK", rate: "5" }]), {});
});

// ---------------------------------------------------------------------------
// E-way bill
// ---------------------------------------------------------------------------
const place = (over = {}) => ({ line1: "1 MG Road", line2: null, city: "Pune", stateCode: "27", postalCode: "411001", ...over });
const eway = (over = {}) => ({
  number: "INV-000012", date: "2026-04-05", type: "tax_invoice", status: "issued", source: "erp", taxRegime: "IN_GST", supplyType: "intra_state",
  currency: "INR", baseCurrency: "INR", exchangeRate: null, grandTotal: "59000", seller: { name: "Seller Pvt Ltd", gstin: GSTIN }, sellerStateCode: "27",
  dispatch: place(), buyer: { name: "Asha", gstin: null }, buyerStateCode: "27", shipTo: place({ city: "Nashik", postalCode: "422001" }),
  transport: { mode: "road", distanceKm: 210, vehicleNumber: "MH12AB1234", vehicleType: null, transporterId: null, transporterName: null, docNo: null, docDate: null },
  lines: [{ description: "Tee", hsnSac: "6109", uom: "pcs", quantity: "100", taxableValue: "50000",
    components: [{ code: "CGST", rate: "9", amount: "4500" }, { code: "SGST", rate: "9", amount: "4500" }] }],
  ...over,
});
const fields = (d) => buildEwayBill(d).issues.map((i) => `${i.field}:${i.code}`);

test("e-way bill: needed above 50,000 INR, not at it; foreign currency at its locked rate; never for exports or outside India", () => {
  const at = (grandTotal, over = {}) => ewayBillBlock(eway({ grandTotal, ...over }));
  assert.equal(at("50000"), "below_threshold");
  assert.equal(at("50000.0049"), "below_threshold", "rounds to 50,000.00");
  assert.equal(at("50000.01"), null);
  const usd = { currency: "USD", baseCurrency: "INR", exchangeRate: "83.3333333333" };
  assert.equal(consignmentValueInr(eway({ grandTotal: "600", ...usd })), "50000.00");
  assert.equal(at("600", usd), "below_threshold");
  assert.equal(at("600.01", usd), null);
  assert.equal(at("600", { ...usd, exchangeRate: null }), "rate_missing");
  assert.equal(at("90000", { supplyType: "export" }), "export");
  assert.equal(at("90000", { taxRegime: "UK_VAT" }), "not_india");
  assert.equal(at("90000", { status: "void" }), "document_state");
  assert.equal(at("90000", { source: "marketplace" }), "document_state");
});

test("e-way bill: a large export is never called 'not required'", () => {
  const need = (grandTotal, over = {}) => ewayBillNeed(eway({ grandTotal, ...over }));
  assert.equal(need("50000.01"), "required");
  assert.equal(need("50000"), "not_required");
  assert.equal(need("90000", { supplyType: "export" }), "export");
  assert.equal(need("50000", { supplyType: "export" }), "not_required");
  const usd = { currency: "USD", baseCurrency: "INR", exchangeRate: null };
  assert.equal(need("600", usd), "unknown");
  assert.equal(need("600", { ...usd, supplyType: "export" }), "export");
  assert.equal(need("90000", { taxRegime: "CUSTOM" }), "not_required");
});

test("e-way bill JSON: consumer sale within the state", () => {
  const built = buildEwayBill(eway({ grandTotal: "59100.50" }));
  assert.equal(built.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(built.payload)), {
    version: "1.0.0621",
    billLists: [{
      userGstin: GSTIN, supplyType: "O", subSupplyType: 1, subSupplyDesc: "", docType: "INV", docNo: "INV-000012", docDate: "05/04/2026", transType: 1,
      fromGstin: GSTIN, fromTrdName: "Seller Pvt Ltd", fromAddr1: "1 MG Road", fromAddr2: "", fromPlace: "Pune", fromPincode: 411001,
      fromStateCode: 27, actualFromStateCode: 27, toGstin: "URP", toTrdName: "Asha", toAddr1: "1 MG Road", toAddr2: "", toPlace: "Nashik",
      toPincode: 422001, toStateCode: 27, actualToStateCode: 27, totalValue: 50000, cgstValue: 4500, sgstValue: 4500, igstValue: 0, cessValue: 0,
      TotNonAdvolVal: 0, OthValue: 100.5, totInvValue: 59100.5, transMode: "1", transDistance: "210", transporterName: "", transporterId: "",
      transDocNo: "", transDocDate: "", vehicleNo: "MH12AB1234", vehicleType: "R", mainHsnCode: 6109,
      itemList: [{ itemNo: 1, productName: "Tee", productDesc: "Tee", hsnCode: 6109, quantity: 100, qtyUnit: "PCS", taxableAmount: 50000,
        sgstRate: 9, cgstRate: 9, igstRate: 0, cessRate: 0, cessNonAdvol: 0 }],
    }],
  });
});

test("e-way bill JSON: inter-state B2B by rail, shipped elsewhere, in dollars; the parts add up in paise", () => {
  const built = buildEwayBill(eway({
    supplyType: "inter_state", currency: "USD", baseCurrency: "INR", exchangeRate: "83.1234567891", grandTotal: "1180",
    buyer: { name: "Bharat Ltd", gstin: "29aagcb7383j1z4" }, buyerStateCode: "29", shipTo: place({ stateCode: "33", city: "Chennai", postalCode: "600001" }),
    dispatch: place({ stateCode: "24", city: "Surat", postalCode: "395003" }), type: "delivery_challan",
    transport: { mode: "rail", distanceKm: 1300, vehicleNumber: "MH12AB1234", vehicleType: "regular", transporterId: "29AAGCB7383J1Z4", transporterName: "Rail Co", docNo: "RR-77", docDate: "2026-04-06" },
    lines: [{ description: "Tee", hsnSac: "61091000", uom: "ea", quantity: "10.5", taxableValue: "1000", components: [{ code: "IGST", rate: "18", amount: "180" }] }],
  }));
  const b = built.payload.billLists[0];
  assert.deepEqual([b.docType, b.subSupplyType, b.transType, b.transMode, b.transDocNo, b.transDocDate, b.vehicleNo], ["CHL", 8, 4, "2", "RR-77", "06/04/2026", ""]);
  assert.deepEqual([b.toGstin, b.toStateCode, b.actualToStateCode, b.fromStateCode, b.actualFromStateCode], ["29AAGCB7383J1Z4", 29, 33, 27, 24]);
  assert.deepEqual([b.totInvValue, b.totalValue, b.igstValue, b.cgstValue], [98085.68, 83123.46, 14962.22, 0]);
  const paise = (v) => Math.round(v * 100);
  assert.equal(paise(b.totalValue) + paise(b.igstValue) + paise(b.OthValue), paise(b.totInvValue));
  assert.equal(b.itemList[0].qtyUnit, "NOS");
});

test("e-way bill: every missing or wrong field is named, and no file is built", () => {
  const empty = place({ line1: null, city: null, stateCode: null, postalCode: null });
  assert.deepEqual(fields(eway({
    number: "INV/2026-27/0000012", seller: { name: null, gstin: null }, sellerStateCode: null, buyer: { name: null, gstin: "XX" }, buyerStateCode: null,
    dispatch: empty, shipTo: place({ postalCode: "01234", stateCode: "96" }),
    transport: { mode: null, distanceKm: null, vehicleNumber: null, vehicleType: null, transporterId: null, transporterName: null, docNo: null, docDate: null },
    lines: [{ ...eway().lines[0], hsnSac: null }],
  })), [
    "docNo:too_long", "seller.gstin:required", "seller.name:required", "seller.state:required", "buyer.name:required", "buyer.gstin:invalid",
    "buyer.state:required", "dispatch.address:required", "dispatch.place:required", "dispatch.state:required", "dispatch.pin:required",
    "shipTo.state:invalid", "shipTo.pin:invalid", "transport.mode:required", "transport.distanceKm:required", "lines.0.hsnSac:required",
  ]);
  const move = (over) => eway({ transport: { ...eway().transport, ...over } });
  assert.deepEqual(fields(move({ vehicleNumber: null })), ["transport.vehicleNumber:required"]);
  assert.equal(buildEwayBill(move({ vehicleNumber: null, transporterId: "29AAGCB7383J1Z4" })).ok, true, "the transporter adds the vehicle later");
  assert.deepEqual(fields(move({ mode: "air", vehicleNumber: null })), ["transport.docNo:required", "transport.docDate:required"]);
  assert.deepEqual(fields(move({ mode: "ship", docNo: "BL-1", docDate: "2026-04-04" })), ["transport.docDate:before_document"]);
  assert.deepEqual(fields(move({ distanceKm: 4001 })), ["transport.distanceKm:invalid"]);
  assert.deepEqual(fields(eway({ lines: [{ ...eway().lines[0], hsnSac: "998814" }] })), ["lines:required"], "services are not transported");
});

test("state codes come from a code or a name", () => {
  assert.deepEqual(["27", "7", "Maharashtra", " tamil nadu ", "ka", "IN-HR", "TX", "Texas", "99", "", null].map(gstStateCode), ["27", "07", "27", "33", "29", "06", null, null, null, null, null]);
});

// ---------------------------------------------------------------------------
// Financial year
// ---------------------------------------------------------------------------
test("the Indian financial year turns at midnight on 1 April in the workspace's time zone", () => {
  const fy = (iso, tz = "Asia/Kolkata") => indianFyLabel(indianFyStart(new Date(iso), tz));
  assert.equal(fy("2026-03-31T18:29:59Z"), "FY 2025-26", "31 March 23:59:59 in India");
  assert.equal(fy("2026-03-31T18:30:00Z"), "FY 2026-27", "1 April 00:00 in India");
  assert.equal(fy("2026-03-31T18:30:00Z", "UTC"), "FY 2025-26");
  assert.equal(fy("2026-01-01T00:00:00Z"), "FY 2025-26");
  assert.equal(fy("2099-04-01T00:00:00Z"), "FY 2099-00");
});

test("suggested prefixes replace the old year or add the new one within 16 characters", () => {
  const next = (prefix, digits = 6) => suggestFyPrefix(prefix, 2026, digits);
  assert.deepEqual(["INV-", "INV/25-26/", "INV2526-", "INV/2025-26/", "INV-2025-", "B2B-"].map((p) => next(p)),
    ["INV/26-27/", "INV/26-27/", "INV2627-", "INV/2026-27/", "INV-2026-", "B2B/26-27/"]);
  assert.equal(next("INV/26-27/"), "INV/26-27/", "already right");
  assert.equal(next("RETAIL-"), "RETAIL2627-".length + 6 <= 16 ? "RETAIL2627-" : "RETAIL26-");
  assert.equal(next("WAREHOUSE-ONE-"), "WAREHOUSE-ONE-", "nothing fits: left as it is");
});

const series = (over = {}) => ({ seriesKey: "tax_invoice", prefix: "INV-", pendingPrefix: null, padding: 6, nextNumber: "12", fiscalYear: null, createdAt: "2025-06-01T00:00:00Z", ...over });
test("reminder: from 15 March until the series is confirmed for the new year; India only", () => {
  const at = (iso, list) => fyPrefixReminder("IN", "Asia/Kolkata", list, new Date(iso));
  assert.equal(at("2026-03-14T18:29:59Z", [series()]).needed, false, "14 March 23:59 in India");
  const march = at("2026-03-14T18:30:00Z", [series(), series({ seriesKey: "quotation", prefix: "QT-" })]);
  assert.deepEqual(march, {
    needed: true, currentFy: "FY 2025-26", targetFy: "FY 2026-27", effectiveFrom: "2026-04-01", suggestedPrefixes: { tax_invoice: "INV/26-27/" },
    unconfirmedSeries: [{ seriesKey: "tax_invoice", prefix: "INV-", confirmedFy: "FY 2025-26" }],
  }, "quotations need no yearly prefix");
  assert.equal(at("2026-03-31T18:30:00Z", [series()]).currentFy, "FY 2026-27");
  assert.equal(at("2026-09-01T00:00:00Z", [series()]).needed, true, "still open in September");
  assert.equal(at("2026-09-01T00:00:00Z", [series({ fiscalYear: "FY 2026-27" })]).needed, false);
  assert.equal(at("2026-09-01T00:00:00Z", [series({ createdAt: "2026-05-01T00:00:00Z" })]).needed, false, "a series first used this year is not overdue");
  assert.equal(at("2027-03-20T00:00:00Z", [series({ fiscalYear: "FY 2026-27" })]).needed, true);
  assert.equal(at("2026-04-02T00:00:00Z", []).needed, false);
  for (const country of ["AE", "US", null]) assert.equal(fyPrefixReminder(country, "Asia/Dubai", [series()], new Date("2026-04-02")), null);
});
