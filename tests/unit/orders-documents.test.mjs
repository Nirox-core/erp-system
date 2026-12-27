import assert from "node:assert/strict";
import { test } from "node:test";

import { SandboxMarketplaceAdapter } from "../../adapters/marketplace/sandbox.ts";
import { looksLikePdf, PdfDocument, pdfSafeText, wrapText } from "../../lib/documents/pdf.ts";
import { creditNoteDocument, invoiceDocument, localDay, packingSlipDocument, picklistDocument, renderA4, renderThermal } from "../../lib/documents/render.ts";
import { buildAccountingExport, GstCurrencyError, gstDate, gstPlaceOfSupply } from "../../lib/exports/accounting.ts";
import { ACCOUNTING_EXPORT_KINDS, exportKindsFor } from "../../lib/exports/kinds.ts";
import { buildZip, crc32, safeZipName } from "../../lib/exports/zip.ts";
import { parseUnits, sumUnits } from "../../lib/money/decimal.ts";
import {
  formatDocumentNumber,
  keepsSavedOverrides,
  priceDocument,
  PricingError,
  taxNotesForAudit,
  validateSplitPayments,
} from "../../lib/orders/pricing-core.ts";

const IN_PROFILE = {
  regime: "IN_GST",
  pricesIncludeTax: false,
  sellerCountry: "IN",
  config: { home_region: "27", default_rate: "18", rates: { GST5: "5" } },
};
const CTX = { currency: "INR", placeOfSupply: "27" };
const P1 = { id: "p1", sku: "SKU-1", name: "Widget", hsnSac: "8471", uom: "ea", sellingPrice: "100", taxCode: null };
const PRODUCTS = new Map([[P1.id, P1]]);

const latin1 = (bytes) => Buffer.from(bytes).toString("latin1");

test("invoice and credit note PDFs carry the registered address, support contact and the settled amounts", () => {
  const address = { line1: "7 Mill Road", line2: null, city: "Pune", region: "MH", postalCode: "411001", countryCode: "IN" };
  const none = { line1: null, line2: null, city: null, region: null, postalCode: null, countryCode: null };
  const inv = {
    invoiceNumber: "INV-1", invoiceType: "tax_invoice", status: "paid", channel: null, currency: "INR", taxRegime: "IN_GST", issuedAt: "2026-01-01T00:00:00Z",
    seller: { name: "Acme", legalName: "Acme Pvt Ltd", taxId: "27AAAAA0000A1Z5", supportEmail: "help@acme.test", supportPhone: "+91 20 1234", address },
    buyer: { name: "Buyer", taxId: null, address: none },
    subtotal: "200", discountTotal: "0", roundingAdjustment: "0", grandTotal: "236", amountPaid: "236", amountCredited: "118", amountRefunded: "118", balanceDue: "0",
    taxBreakdown: [], items: [], payments: [],
  };
  const seller = ["Acme Pvt Ltd", "7 Mill Road, Pune, MH, 411001, IN", "Tax ID: 27AAAAA0000A1Z5", "help@acme.test | +91 20 1234"];
  const doc = invoiceDocument(inv);
  assert.deepEqual(doc.seller.lines, seller);
  assert.deepEqual(doc.totals.slice(-4).map((t) => [t.label, t.value]), [["Paid", "236.00"], ["Credited", "118.00"], ["Refunded", "118.00"], ["Balance due", "0.00"]]);
  const note = { creditNumber: "CN-1", status: "issued", currency: "INR", subtotal: "100", taxTotal: "18", amount: "118", reason: null, restocked: false, issuedAt: null };
  assert.deepEqual(creditNoteDocument(inv, note, []).seller.lines, seller);
  assert.ok(renderA4(doc).length > 500);
});

// ---------------------------------------------------------------------------
// Pricing (server-side price authority)
// ---------------------------------------------------------------------------
test("pricing: catalog price is the default and tax is computed server-side", () => {
  const doc = priceDocument({
    profile: IN_PROFILE,
    context: CTX,
    products: PRODUCTS,
    lines: [{ productId: "p1", description: null, quantity: "2", hsnSac: null, taxCode: null }],
    allowPriceOverride: false,
  });
  assert.equal(doc.lines[0].product_id, "p1");
  assert.equal(doc.lines[0].taxable_value, "200");
  assert.equal(doc.totals.tax_total, "36");
  assert.equal(doc.totals.grand_total, "236");
});

test("pricing: overrides, discounts and custom lines need the override permission", () => {
  const base = { profile: IN_PROFILE, context: CTX, products: PRODUCTS, allowPriceOverride: false };
  const line = { productId: "p1", description: null, quantity: "1", hsnSac: null, taxCode: null };
  const code = (fn) => {
    try {
      fn();
    } catch (e) {
      assert.ok(e instanceof PricingError);
      return `${e.code}:${e.detail}`;
    }
    return "no error";
  };
  assert.equal(code(() => priceDocument({ ...base, lines: [{ ...line, unitPrice: "1" }] })), "price_override:unit_price");
  assert.equal(code(() => priceDocument({ ...base, lines: [{ ...line, discount: "5" }] })), "price_override:discount");
  assert.equal(
    code(() => priceDocument({ ...base, lines: [{ ...line, productId: null, description: "Fee", unitPrice: "1" }] })),
    "price_override:product_id"
  );
  assert.equal(code(() => priceDocument({ ...base, lines: [{ ...line, productId: "nope" }] })), "product_missing:product_id");
  // Same price as the catalog (different spelling) is not an override.
  assert.equal(code(() => priceDocument({ ...base, lines: [{ ...line, unitPrice: "100.00" }] })), "no error");
  // With the permission an override is accepted, but JPY prices must be whole units.
  const ok = priceDocument({ ...base, allowPriceOverride: true, lines: [{ ...line, unitPrice: "90", discount: "10" }] });
  assert.equal(ok.lines[0].taxable_value, "80");
  assert.equal(
    code(() => priceDocument({ ...base, context: { currency: "JPY" }, allowPriceOverride: true, lines: [{ ...line, unitPrice: "9.5" }] })),
    "price_missing:unit_price_whole"
  );
});

test("split payments: exact sum, one cash line, change only from cash", () => {
  assert.deepEqual(
    validateSplitPayments("118", [
      { method: "cash", amount: "100", tendered: "120" },
      { method: "upi", amount: "18" },
    ], "INR"),
    { paid: "118.00", changeDue: "20.00" }
  );
  const fails = (payments, total = "118") => assert.throws(() => validateSplitPayments(total, payments, "INR"), PricingError);
  fails([{ method: "cash", amount: "100" }]); // short
  fails([{ method: "cash", amount: "120" }]); // over (change comes from tendered, not amount)
  fails([{ method: "cash", amount: "100", tendered: "90" }, { method: "upi", amount: "18" }]);
  fails([{ method: "cash", amount: "59" }, { method: "cash", amount: "59" }]);
  fails([{ method: "card", amount: "118", tendered: "200" }]);
  fails([{ method: "upi", amount: "-1" }, { method: "upi", amount: "119" }]);
  fails([{ method: "upi", amount: "118.001" }]);
  fails([]);
});

test("document numbers are zero-padded and never non-positive", () => {
  assert.equal(formatDocumentNumber("INV-", 1, 6), "INV-000001");
  assert.equal(formatDocumentNumber("POS-", 1234567, 6), "POS-1234567");
  assert.throws(() => formatDocumentNumber("INV-", 0, 6), RangeError);
});

// ---------------------------------------------------------------------------
// Accounting exports
// ---------------------------------------------------------------------------
function exportDoc(overrides = {}) {
  return {
    docType: "invoice",
    number: "INV-000001",
    invoiceType: "tax_invoice",
    date: "2026-04-05",
    dueDate: null,
    status: "issued",
    source: "erp",
    channel: null,
    buyerName: "Acme",
    buyerTaxId: null,
    placeOfSupply: "27",
    supplyType: "intra_state",
    reverseCharge: false,
    taxRegime: "IN_GST",
    currency: "INR",
    baseCurrency: "INR",
    exchangeRate: null,
    subtotal: "200",
    taxTotal: "36",
    grandTotal: "236",
    baseGrandTotal: null,
    againstNumber: null,
    againstTotal: null,
    lines: [
      {
        description: "Widget",
        sku: "SKU-1",
        hsnSac: "8471",
        uom: "ea",
        quantity: "2",
        unitPrice: "100",
        discount: "0",
        taxableValue: "200",
        taxRate: "18",
        taxAmount: "36",
        lineTotal: "236",
        components: [
          { code: "CGST", rate: "9", amount: "18" },
          { code: "SGST", rate: "9", amount: "18" },
        ],
      },
    ],
    ...overrides,
  };
}

test("accounting CSV neutralises spreadsheet formulas in text cells", () => {
  const csv = buildAccountingExport("register", "generic", [exportDoc({ buyerName: "=HYPERLINK(\"x\")" })]);
  assert.ok(!csv.includes(",=HYPERLINK"), "formula must not start a cell");
  assert.ok(csv.includes("'=HYPERLINK"));
  assert.ok(csv.endsWith("\r\n"));
});

test("GSTR-1: B2B / B2CL / B2CS split and void + non-GST documents excluded", () => {
  const docs = [
    exportDoc({ number: "INV-1", buyerTaxId: "27AAPFU0939F1ZV" }),
    exportDoc({ number: "INV-2", supplyType: "inter_state", placeOfSupply: "29", grandTotal: "150000" }),
    exportDoc({ number: "INV-3" }),
    exportDoc({ number: "INV-4", status: "void" }),
    exportDoc({ number: "INV-5", taxRegime: "UK_VAT" }),
    exportDoc({ number: "PF-1", invoiceType: "proforma" }),
  ];
  const b2b = buildAccountingExport("gstr1_b2b", "generic", docs);
  assert.match(b2b, /27AAPFU0939F1ZV,Acme,INV-1,05-Apr-2026,236\.00,27-Maharashtra,N,,Regular B2B,,18,200\.00,0\.00/);
  assert.equal(b2b.trim().split("\r\n").length, 2);
  const b2cl = buildAccountingExport("gstr1_b2cl", "generic", docs);
  assert.ok(b2cl.includes("INV-2") && b2cl.includes("29-Karnataka"));
  assert.equal(b2cl.trim().split("\r\n").length, 2);
  const b2cs = buildAccountingExport("gstr1_b2cs", "generic", docs);
  assert.equal(b2cs.trim().split("\r\n").length, 2);
  assert.match(b2cs, /OE,27-Maharashtra,18,,200\.00,0\.00,/);
  for (const csv of [b2b, b2cl, b2cs]) for (const n of ["INV-4", "INV-5", "PF-1"]) assert.ok(!csv.includes(n));
});

test("GSTR-1 HSN summary aggregates quantity, value and CGST/SGST; rates sort numerically", () => {
  const five = { ...exportDoc().lines[0], taxRate: "5", taxAmount: "10", lineTotal: "210", components: [] };
  const hsn = buildAccountingExport("gstr1_hsn_b2c", "generic", [
    exportDoc(),
    exportDoc({ number: "INV-2" }),
    exportDoc({ number: "INV-3", lines: [five] }),
  ]);
  const rows = hsn.trim().split("\r\n").slice(1);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^8471,Widget,NOS-NUMBERS,2,210\.00,5,200\.00/);
  assert.match(rows[1], /^8471,Widget,NOS-NUMBERS,4,472\.00,18,400\.00,0\.00,36\.00,36\.00,0\.00$/);
});

/** Rows of a CSV without its header, split on commas (the fixtures contain none). */
const gstRows = (kind, docs) =>
  buildAccountingExport(kind, "generic", docs).trim().split("\r\n").slice(1).map((r) => r.split(","));
const GSTIN = "27AAPFU0939F1ZV";
const creditNote = (overrides = {}) =>
  exportDoc({ docType: "credit_note", invoiceType: "credit_note", number: "CN-1", againstNumber: "INV-1", againstTotal: "236", ...overrides });
const taxFree = (line) => ({ ...line, taxRate: "0", taxAmount: "0", lineTotal: line.taxableValue, components: [] });

test("GSTR-1 CDNR: credit notes to registered buyers, one row per rate; void notes never", () => {
  const five = { ...exportDoc().lines[0], taxRate: "5", taxableValue: "100", taxAmount: "5", lineTotal: "105", components: [] };
  const docs = [
    exportDoc({ number: "INV-1", buyerTaxId: GSTIN }),
    creditNote({ buyerTaxId: GSTIN.toLowerCase(), grandTotal: "341", lines: [exportDoc().lines[0], five] }),
    creditNote({ number: "CN-VOID", buyerTaxId: GSTIN, status: "void" }),
    creditNote({ number: "CN-B2C" }),
    creditNote({ number: "CN-UK", buyerTaxId: GSTIN, taxRegime: "UK_VAT" }),
  ];
  const head = [GSTIN, "Acme", "CN-1", "05-Apr-2026", "C", "27-Maharashtra", "N", "Regular B2B", "341.00", ""];
  assert.deepEqual(gstRows("gstr1_cdnr", docs), [
    [...head, "18", "200.00", "0.00"],
    [...head, "5", "100.00", "0.00"],
  ]);
  assert.ok(!buildAccountingExport("gstr1_b2b", "generic", docs).includes("CN-1"), "a note is not an invoice");
});

test("GSTR-1 CDNUR: B2CL follows the credited invoice's value, not the note's; small B2C notes net off B2CS", () => {
  const far = { supplyType: "inter_state", placeOfSupply: "29" };
  const docs = [
    exportDoc({ number: "INV-SMALL", ...far }),
    exportDoc({ number: "INV-SMALL-2", ...far }),
    creditNote({ number: "CN-LARGE", ...far, againstTotal: "150000" }),
    creditNote({ number: "CN-EDGE", ...far, againstTotal: "100000" }),
    creditNote({ number: "CN-REGISTERED", ...far, buyerTaxId: GSTIN, againstTotal: "150000" }),
  ];
  assert.deepEqual(gstRows("gstr1_cdnur", docs), [
    ["B2CL", "CN-LARGE", "05-Apr-2026", "C", "29-Karnataka", "236.00", "", "18", "200.00", "0.00"],
  ]);
  assert.deepEqual(gstRows("gstr1_b2cs", docs), [["OE", "29-Karnataka", "18", "", "200.00", "0.00", ""]]);
});

test("GSTR-1 HSN summary is net of credit notes, also when the sale was in an earlier period", () => {
  const half = { ...exportDoc().lines[0], quantity: "1", taxableValue: "100", taxAmount: "18", lineTotal: "118",
    components: [{ code: "CGST", rate: "9", amount: "9" }, { code: "SGST", rate: "9", amount: "9" }] };
  const note = creditNote({ grandTotal: "118", lines: [half] });
  assert.deepEqual(gstRows("gstr1_hsn_b2c", [exportDoc(), note])[0].slice(3), ["1", "118.00", "18", "100.00", "0.00", "9.00", "9.00", "0.00"]);
  assert.deepEqual(gstRows("gstr1_hsn_b2c", [note])[0].slice(3), ["-1", "-118.00", "18", "-100.00", "0.00", "-9.00", "-9.00", "0.00"]);
  assert.deepEqual(gstRows("gstr1_hsn_b2c", [exportDoc(), creditNote()])[0].slice(3), ["0", "0.00", "18", "0.00", "0.00", "0.00", "0.00", "0.00"]);
});

test("GSTR-1 converts foreign documents with their locked rate: exact, rounded once per cell", () => {
  const usd = { currency: "USD", supplyType: "inter_state", placeOfSupply: "29", exchangeRate: "83.1234567891" };
  const line = { ...exportDoc().lines[0], taxableValue: "0.01", taxAmount: "0", lineTotal: "0.01", components: [] };
  // 7 x 0.01 x 83.1234567891 = 5.8186..; rounding each document first would give 7 x 0.83 = 5.81.
  assert.equal(gstRows("gstr1_b2cs", Array.from({ length: 7 }, () => exportDoc({ ...usd, lines: [line] })))[0][4], "5.82");
  // Beyond the 15-16 digits a float can hold.
  const big = { ...line, taxableValue: "9999999999.99", lineTotal: "9999999999.99" };
  const doc = exportDoc({ ...usd, buyerTaxId: GSTIN, grandTotal: "9999999999.99", exchangeRate: "83.1234567891", lines: [big] });
  const row = gstRows("gstr1_b2b", [doc])[0];
  assert.deepEqual([row[4], row[11]], ["831234567890.17", "831234567890.17"]);
  // The B2CL threshold is an INR value: 1,500 USD is above it, 1,000 USD is not.
  const sized = (number, grandTotal) => exportDoc({ ...usd, number, grandTotal });
  assert.deepEqual(gstRows("gstr1_b2cl", [sized("L", "1500"), sized("S", "1000")]).map((r) => [r[0], r[2]]), [["L", "124685.19"]]);
  // A note uses the rate locked on it, so a full credit nets to exactly zero.
  assert.equal(gstRows("gstr1_hsn_b2c", [exportDoc(usd), creditNote(usd)])[0][4], "0.00");
});

test("GSTR-1 refuses to guess a missing INR rate; the sales register keeps document currency", () => {
  const usd = { number: "INV-USD", currency: "USD" };
  for (const bad of [{ exchangeRate: null }, { exchangeRate: "0" }, { exchangeRate: "1.1", baseCurrency: "AED" }]) {
    assert.throws(() => buildAccountingExport("gstr1_hsn_b2c", "generic", [exportDoc({ ...usd, ...bad })]), (e) => e instanceof GstCurrencyError && e.documentNumber === "INV-USD");
  }
  assert.ok(buildAccountingExport("register", "generic", [exportDoc({ ...usd, exchangeRate: "83" })]).includes(",USD,83,"));
  // Documents outside GSTR-1 cannot block it.
  assert.deepEqual(gstRows("gstr1_hsn_b2c", [exportDoc({ ...usd, taxRegime: "UK_VAT" }), exportDoc({ ...usd, status: "void" })]), []);
});

test("GSTR-1 keeps exports out of B2CS and B2CL; their credit notes go to CDNUR", () => {
  const abroad = { supplyType: "export", placeOfSupply: "CA", currency: "USD", exchangeRate: "83", grandTotal: "200", lines: exportDoc().lines.map(taxFree) };
  const large = { ...abroad, grandTotal: "5000" };
  const docs = [exportDoc({ number: "INV-HOME" }), exportDoc({ ...abroad, number: "EXP-1" }), exportDoc({ ...large, number: "EXP-2" }), creditNote({ ...abroad, againstTotal: "200" })];
  assert.deepEqual(gstRows("gstr1_b2cs", docs), [["OE", "27-Maharashtra", "18", "", "200.00", "0.00", ""]]);
  assert.deepEqual(gstRows("gstr1_b2cl", docs), []);
  assert.deepEqual(gstRows("gstr1_cdnur", docs), [["EXPWOP", "CN-1", "05-Apr-2026", "C", "", "16600.00", "", "0", "16600.00", "0.00"]]);
  const withTax = creditNote({ ...abroad, lines: exportDoc().lines });
  assert.equal(gstRows("gstr1_cdnur", [withTax])[0][0], "EXPWP");
});

test("GSTR-1 export kinds are offered to workspaces in India only", () => {
  assert.deepEqual([...exportKindsFor("IN")], [...ACCOUNTING_EXPORT_KINDS]);
  for (const country of ["US", "AE", "", null]) assert.deepEqual([...exportKindsFor(country)], ["register"]);
});

test("sales register: proformas, challans and void documents are never exported as sales", () => {
  const docs = [
    exportDoc({ number: "INV-KEEP" }),
    exportDoc({ number: "PI-SKIP", invoiceType: "proforma" }),
    exportDoc({ number: "DC-SKIP", invoiceType: "delivery_challan" }),
    exportDoc({ number: "VOID-SKIP", status: "void" }),
  ];
  for (const format of ["generic", "tally", "zoho_books", "xero", "quickbooks"]) {
    const csv = buildAccountingExport("register", format, docs);
    assert.ok(csv.includes("INV-KEEP"), format);
    assert.equal(/SKIP/.test(csv), false, format);
  }
});

test("exports keep three-decimal currencies exact (KWD)", () => {
  const doc = exportDoc({ currency: "KWD" });
  doc.lines = [{ ...doc.lines[0], unitPrice: "1.2350" }];
  assert.ok(buildAccountingExport("register", "tally", [doc]).includes(",1.235,"));
});

test("document dates are the calendar day in the tenant time zone", () => {
  assert.equal(localDay("2026-03-31T20:00:00.000Z", "Asia/Kolkata"), "2026-04-01");
  assert.equal(localDay("2026-03-31T20:00:00.000Z"), "2026-03-31");
  assert.equal(localDay("2026-03-31", "Asia/Kolkata"), "2026-03-31");
  assert.equal(localDay(null, "Asia/Kolkata"), null);
});

test("sales register: credit notes are negative in every format", () => {
  const cn = exportDoc({ docType: "credit_note", number: "CN-000001", againstNumber: "INV-000001" });
  const generic = buildAccountingExport("register", "generic", [cn]);
  assert.match(generic, /credit_note,CN-000001,.*,-200,18,-36,-236,-236,,INV-000001/);
  assert.match(buildAccountingExport("register", "tally", [cn]), /Credit Note,CN-000001,.*-200\.00,0\.00,-18\.00,-18\.00,0\.00,-236\.00,INR/);
  assert.match(buildAccountingExport("register", "xero", [cn]), /CN-000001,05\/04\/2026,05\/04\/2026,Widget,-2,100\.00/);
  // Zoho Books import is invoices only.
  assert.ok(!buildAccountingExport("register", "zoho_books", [cn]).includes("CN-000001"));
  assert.equal(gstDate("2026-12-31T10:00:00Z"), "31-Dec-2026");
  assert.equal(gstPlaceOfSupply("7"), "07-Delhi");
  assert.equal(gstPlaceOfSupply(null), "");
});

// ---------------------------------------------------------------------------
// PDF writer
// ---------------------------------------------------------------------------
test("pdf: header, escaped strings and a valid xref table", () => {
  const doc = new PdfDocument("Report (draft) \\ test");
  const page = doc.addPage(595.28, 841.89);
  page.text(40, 40, "Paren ( ) and backslash \\ and ₹ sign", { size: 10 });
  const bytes = doc.toBytes();
  assert.ok(looksLikePdf(bytes));
  const s = latin1(bytes);
  assert.ok(s.endsWith("%%EOF\n"));
  assert.ok(s.includes("\\(draft\\) \\\\ test"), "title parentheses / backslash escaped");
  assert.ok(!s.includes("₹"), "non-WinAnsi characters replaced");
  // Every xref offset must point at "<id> 0 obj".
  const xrefAt = Number(/startxref\n(\d+)\n/.exec(s)[1]);
  assert.ok(s.startsWith("xref\n", xrefAt));
  const entries = s.slice(xrefAt).split("\n").slice(3).filter((l) => / 00000 n $/.test(l));
  entries.forEach((line, i) => assert.ok(s.startsWith(`${i + 1} 0 obj`, Number(line.slice(0, 10))), `object ${i + 1}`));
  assert.equal(pdfSafeText("a\u0000b\tc\u20ac"), "ab c?");
  assert.deepEqual(wrapText("", 100, 10), [""]);
  assert.ok(!looksLikePdf(new TextEncoder().encode("<html>%PDF-")));
});

// ---------------------------------------------------------------------------
// Warehouse documents never carry money
// ---------------------------------------------------------------------------
const ORDER = {
  id: "0f0e0d0c-0000-4000-8000-000000000001",
  orderNumber: "SO-000042",
  externalOrderId: null,
  channel: "pos",
  placedAt: "2026-04-05T10:00:00Z",
  slaDueAt: null,
  customerName: "Asha",
  customerPhone: null,
  carrier: "Manual",
  trackingNumber: "TRK1",
  shippingAddress: { line1: "1 Road", line2: null, city: "Pune", region: "MH", postalCode: "411001", countryCode: "IN" },
  items: [
    {
      lineNo: 1, productId: "p1", sku: "SKU-1", name: "Widget", uom: "ea", quantity: "2",
      unitPrice: "98765.4321", lineTotal: "123456.78", taxAmount: "5432.1", components: [],
    },
  ],
};

test("picklist and packing slip render without any price or tax", () => {
  const seller = { name: "Seller", lines: ["Pune"] };
  for (const model of [picklistDocument(ORDER, seller, new Map([["p1", "A-01"]])), packingSlipDocument(ORDER, seller)]) {
    assert.ok(!model.columns.some((c) => /price|total|tax|amount/i.test(c.key)));
    for (const bytes of [renderA4(model), renderThermal(model)]) {
      const s = latin1(bytes);
      assert.ok(looksLikePdf(bytes));
      for (const secret of ["98765", "123456", "5432"]) assert.ok(!s.includes(secret), `${model.kind} leaks ${secret}`);
    }
  }
  assert.equal(picklistDocument(ORDER, { name: "S", lines: [] }, new Map([["p1", "A-01"]])).rows[0].bin, "A-01");
  assert.deepEqual(packingSlipDocument(ORDER, { name: "S", lines: [] }).totals, [{ label: "Total units", value: "2", strong: true }]);
});

// ---------------------------------------------------------------------------
// ZIP (store-only)
// ---------------------------------------------------------------------------
test("zip: crc32, unique safe names and a well-formed central directory", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const taken = new Set();
  const traversal = safeZipName("../../etc/passwd", taken);
  assert.ok(!traversal.includes("/") && !traversal.includes("\\") && !traversal.startsWith("."), traversal);
  assert.equal(safeZipName("INV-1.pdf", taken), "INV-1.pdf");
  assert.equal(safeZipName("inv-1.PDF".replace("PDF", "pdf"), taken), "inv-1-2.pdf");
  const zip = buildZip([
    { name: "a.txt", data: new TextEncoder().encode("hello") },
    { name: "b.txt", data: new Uint8Array(0) },
  ]);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  const eocd = zip.byteLength - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50);
  assert.equal(view.getUint16(eocd + 10, true), 2);
  const cdAt = view.getUint32(eocd + 16, true);
  assert.equal(view.getUint32(cdAt, true), 0x02014b50);
  assert.equal(view.getUint32(cdAt + 16, true), crc32(new TextEncoder().encode("hello")));
  assert.throws(() => buildZip(Array.from({ length: 1001 }, (_, i) => ({ name: `${i}`, data: new Uint8Array(0) }))));
});

// ---------------------------------------------------------------------------
// Sandbox order / document generators
// ---------------------------------------------------------------------------
test("sandbox orders: deterministic pages, inclusive tax adds up, previous order re-emitted as shipped", async () => {
  const adapter = new SandboxMarketplaceAdapter("shopify", "GLOBAL", "conn-1");
  const skus = [{ externalSku: "SHOP-P2", price: "50" }, { externalSku: "SHOP-P3", price: "10" }];
  const first = await adapter.fetchOrders({ since: "2026-01-01T00:00:00Z", sandboxSkus: skus });
  assert.ok(first.ok);
  assert.equal(first.data.nextCursor, "sbx:1");
  const again = await adapter.fetchOrders({ since: "2026-01-01T00:00:00Z", sandboxSkus: skus });
  assert.deepEqual(
    again.ok && again.data.orders.map((o) => o.externalOrderId),
    first.data.orders.map((o) => o.externalOrderId)
  );
  for (const order of first.data.orders) {
    assert.ok(order.lines.length > 0);
    for (const l of order.lines) {
      assert.ok(skus.some((s) => s.externalSku === l.externalSku));
      assert.equal(parseUnits(l.lineTotal), parseUnits(l.unitPrice) * parseUnits(l.quantity) / 10000n);
    }
    const lineSum = sumUnits(order.lines.map((l) => parseUnits(l.lineTotal)));
    assert.equal(parseUnits(order.totals.grandTotal ?? "0"), lineSum + parseUnits(order.totals.shippingTotal ?? "0"));
  }
  const second = await adapter.fetchOrders({ since: "2026-01-01T00:00:00Z", cursor: "sbx:1", sandboxSkus: skus });
  assert.ok(second.ok);
  const shipped = second.data.orders.find((o) => o.status === "shipped");
  assert.equal(shipped?.externalOrderId, first.data.orders[0].externalOrderId);

  const down = await adapter.fetchOrders({ since: "2026-01-01T00:00:00Z", sandboxSkus: [{ externalSku: "X-SBX-DOWN", price: "1" }] });
  assert.equal(down.ok, false);
});

test("sandbox invoices and credit notes: PDF bytes, amounts left to the ERP", async () => {
  const adapter = new SandboxMarketplaceAdapter("shopify", "GLOBAL", "conn-1");
  const inv = await adapter.fetchInvoices({ externalOrderIds: ["O-1"] });
  const cn = await adapter.fetchCreditNotes({ externalOrderIds: ["O-1"] });
  assert.ok(inv.ok && cn.ok);
  assert.equal(inv.data[0].grandTotal, null);
  assert.equal(cn.data[0].invoiceExternalId, inv.data[0].externalId);
  assert.ok(looksLikePdf(inv.data[0].pdf) && looksLikePdf(cn.data[0].pdf));
  const fulfil = await adapter.updateFulfillment({ externalOrderId: "O-1", trackingNumber: "" });
  assert.equal(fulfil.ok, false);
});

// ---------------------------------------------------------------------------
// Tax codes on document lines
// ---------------------------------------------------------------------------
const TAX_LINE = { productId: "p1", quantity: "1", unitPrice: undefined, discount: undefined, taxCode: null, taxReason: null };
const priceTax = (overrides, lines, code = null) =>
  priceDocument({
    profile: IN_PROFILE, context: CTX, products: new Map([["p1", { ...P1, taxCode: code }]]), allowPriceOverride: false, allowTaxOverride: true, ...overrides, lines,
  });
const pricingCode = (fn) => {
  try {
    fn();
    return "no error";
  } catch (err) {
    assert.ok(err instanceof PricingError, String(err));
    return err.code;
  }
};

test("tax lines: own code, fallback and override each say how they were taxed", () => {
  const own = priceTax({}, [TAX_LINE], "gst5").lines[0];
  assert.deepEqual([own.tax_code, own.tax_rate, own.tax_note], ["GST5", "5", null], "spelled as in the table");
  const plain = priceTax({}, [TAX_LINE]).lines[0];
  assert.deepEqual([plain.tax_code, plain.tax_rate, plain.tax_note], [null, "18", null]);
  const doc = priceTax({}, [TAX_LINE, { ...TAX_LINE, taxCode: "gst5", taxReason: "Agreed" }], "OLDVAT");
  assert.deepEqual([doc.lines[0].tax_code, doc.lines[0].tax_rate, doc.lines[0].tax_note], ["OLDVAT", "18", { kind: "fallback" }]);
  assert.deepEqual([doc.lines[1].tax_code, doc.lines[1].tax_rate, doc.lines[1].tax_note], ["GST5", "5", { kind: "override", reason: "Agreed", from_code: "OLDVAT", from_rate: "18" }]);
  assert.deepEqual(taxNotesForAudit(doc.lines), [
    { line_no: 1, kind: "fallback", tax_code: "OLDVAT", tax_rate: "18" },
    { line_no: 2, kind: "override", tax_code: "GST5", tax_rate: "5", old_tax_code: "OLDVAT", old_tax_rate: "18", reason: "Agreed" },
  ]);
  assert.deepEqual(taxNotesForAudit(priceTax({}, [TAX_LINE], "GST5").lines), []);
  // An export charges nothing, so an unknown code is no problem there.
  assert.equal(priceTax({ context: { currency: "INR", buyerCountry: "US" } }, [TAX_LINE], "OLDVAT").lines[0].tax_note, null);
});

test("tax overrides need permission and a configured code, not a reason", () => {
  const change = { ...TAX_LINE, taxCode: "GST5", taxReason: "Agreed" };
  assert.equal(pricingCode(() => priceTax({ allowTaxOverride: false }, [change])), "tax_override");
  assert.equal(priceTax({}, [{ ...change, taxReason: null }]).lines[0].tax_note.reason, null);
  assert.equal(pricingCode(() => priceTax({}, [{ ...change, taxCode: "GST99" }])), "tax_code_unknown");
  assert.equal(pricingCode(() => priceTax({}, [{ ...change, taxCode: "constructor" }])), "tax_code_unknown");
});

test("a sales rep keeps saved overrides but cannot add, change or copy one", () => {
  const saved = [{ productId: "p1", taxCode: "GST5", reason: "Agreed" }];
  assert.equal(keepsSavedOverrides([], saved), true);
  assert.equal(keepsSavedOverrides([{ productId: "p1", taxCode: "gst5", reason: "Agreed" }], saved), true);
  for (const patch of [{ productId: "p2" }, { taxCode: "GST12" }, { reason: "Mine" }, { reason: null }]) assert.equal(keepsSavedOverrides([{ ...saved[0], ...patch }], saved), false);
  assert.equal(keepsSavedOverrides([saved[0], saved[0]], saved), false);
  const silent = [{ ...saved[0], reason: null }];
  assert.equal(keepsSavedOverrides(silent, silent), true, "a saved change without a reason is kept too");
});
