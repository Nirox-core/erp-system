import assert from "node:assert/strict";
import { test } from "node:test";

import { SandboxMarketplaceAdapter } from "../../adapters/marketplace/sandbox.ts";
import { looksLikePdf, PdfDocument, pdfSafeText, wrapText } from "../../lib/documents/pdf.ts";
import { localDay, packingSlipDocument, picklistDocument, renderA4, renderThermal } from "../../lib/documents/render.ts";
import { buildAccountingExport, gstDate, gstPlaceOfSupply } from "../../lib/exports/accounting.ts";
import { buildZip, crc32, safeZipName } from "../../lib/exports/zip.ts";
import { parseUnits, sumUnits } from "../../lib/money/decimal.ts";
import {
  formatDocumentNumber,
  priceDocument,
  PricingError,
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
    exchangeRate: null,
    subtotal: "200",
    taxTotal: "36",
    grandTotal: "236",
    baseGrandTotal: null,
    againstNumber: null,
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
  const hsn = buildAccountingExport("gstr1_hsn", "generic", [
    exportDoc(),
    exportDoc({ number: "INV-2" }),
    exportDoc({ number: "INV-3", lines: [five] }),
  ]);
  const rows = hsn.trim().split("\r\n").slice(1);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^8471,Widget,NOS-NUMBERS,2,210\.00,5,200\.00/);
  assert.match(rows[1], /^8471,Widget,NOS-NUMBERS,4,472\.00,18,400\.00,0\.00,36\.00,36\.00,0\.00$/);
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
