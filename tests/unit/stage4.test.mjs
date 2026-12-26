import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { debitNoteDocument, invoiceDocument, renderA4, renderThermal } from "../../lib/documents/render.ts";
import { encodeQr } from "../../lib/invoices/qr-code.ts";
import { reminderMessage, whatsappNumber, whatsappReminderUrl } from "../../lib/invoices/reminder-copy.ts";
import { arrivalPayload, arrivalRows, newBatchRow } from "../../lib/inventory/batch-rows.ts";
import { UPI_ID_PATTERN, upiPaymentUri, upiQrForInvoice, upiQrState } from "../../lib/invoices/upi-qr.ts";
import { supplierReturnCreateSchema, supplierReturnIssueSchema } from "../../lib/procurement/schemas.ts";
import { CLAIM_NEXT, claimUpdateSchema, orderRefundSchema, returnCreateSchema, returnReceiveSchema, returnResolveSchema } from "../../lib/returns/schemas.ts";
import { businessProfileUpdateSchema } from "../../lib/tenant/business-profile.ts";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const messages = JSON.parse(read("messages/en.json"));
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const KEY = "unit-key-0001";
const NOW = "2026-12-26T10:00:00.000Z";
const codes = (r) => (r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}:${i.message}`));

// ---------------------------------------------------------------------------
// A reader for the codes, written from the standard and not from the encoder: walks the matrix, undoes the mask,
// de-interleaves, checks every block's Reed-Solomon syndromes and reads the byte segment.
// ---------------------------------------------------------------------------
const EXP = [1];
for (let i = 1; i < 255; i += 1) EXP[i] = (EXP[i - 1] << 1) ^ (EXP[i - 1] & 128 ? 0x11d : 0);
const LOG = new Map(EXP.map((v, i) => [v, i]));
const mul = (a, b) => (a && b ? EXP[(LOG.get(a) + LOG.get(b)) % 255] : 0);
/** version: [error words per block, [blocks, data words] groups, alignment centres] for level M (ISO/IEC 18004 table 9). */
const LEVEL_M = {
  4: [18, [[2, 32]], [6, 26]],
  5: [24, [[2, 43]], [6, 30]],
  6: [16, [[4, 27]], [6, 34]],
  7: [18, [[4, 31]], [6, 22, 38]],
  8: [22, [[2, 38], [2, 39]], [6, 24, 42]],
  9: [22, [[3, 36], [2, 37]], [6, 26, 46]],
  10: [26, [[4, 43], [1, 44]], [6, 28, 50]],
  13: [22, [[8, 37], [1, 38]], [6, 34, 62]],
};
const MASK = [
  (r, c) => (r + c) % 2, (r) => r % 2, (_r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2,
  (r, c) => ((r * c) % 2) + ((r * c) % 3), (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2,
];
function readQr(m) {
  const n = m.length;
  const version = (n - 17) / 4;
  const [ecc, groups, centres] = LEVEL_M[version] ?? assert.fail(`no table for version ${version}`);
  const format = [0, 1, 2, 3, 4, 5, 7, 8].map((c) => m[8][c]).concat([7, 5, 4, 3, 2, 1, 0].map((r) => m[r][8]));
  const second = [1, 2, 3, 4, 5, 6, 7].map((i) => m[n - i][8]).concat([8, 7, 6, 5, 4, 3, 2, 1].map((i) => m[8][n - i]));
  assert.deepEqual(format, second, "both copies of the format information agree");
  const bits = format.reduce((a, b) => (a << 1) | (b ? 1 : 0), 0) ^ 0b101010000010010;
  assert.equal(bits >> 13, 0b00, "level M");
  const mask = MASK[(bits >> 10) & 7];
  const reserved = (r, c) => {
    if (r === 6 || c === 6) return true;
    if ((r < 9 && c < 9) || (r < 9 && c >= n - 8) || (r >= n - 8 && c < 9)) return true;
    if (version >= 7 && ((r < 6 && c >= n - 11) || (c < 6 && r >= n - 11))) return true;
    const last = centres.at(-1);
    return centres.some((y) => centres.some((x) => !((y === 6 && x === 6) || (y === 6 && x === last) || (y === last && x === 6)) && Math.abs(r - y) <= 2 && Math.abs(c - x) <= 2));
  };
  const stream = [];
  let up = true;
  for (let c = n - 1; c > 0; c -= 2) {
    if (c === 6) c -= 1;
    for (let k = 0; k < n; k += 1) {
      const r = up ? n - 1 - k : k;
      for (const col of [c, c - 1]) if (!reserved(r, col)) stream.push(m[r][col] !== (mask(r, col) === 0) ? 1 : 0);
    }
    up = !up;
  }
  const words = [];
  for (let i = 0; i + 8 <= stream.length; i += 8) words.push(parseInt(stream.slice(i, i + 8).join(""), 2));
  const blocks = groups.flatMap(([count, size]) => Array.from({ length: count }, () => ({ size, words: [] })));
  let at = 0;
  for (let i = 0; i < Math.max(...blocks.map((b) => b.size)); i += 1) for (const b of blocks) if (i < b.size) b.words.push(words[at++]);
  const data = blocks.flatMap((b) => b.words);
  for (let i = 0; i < ecc; i += 1) for (const b of blocks) b.words.push(words[at++]);
  assert.equal(at, words.length, "every codeword is used");
  for (const b of blocks) for (let s = 0; s < ecc; s += 1) assert.equal(b.words.reduce((acc, w) => mul(acc, EXP[s]) ^ w, 0), 0, "error correction is valid");
  const payload = data.map((w) => w.toString(2).padStart(8, "0")).join("");
  assert.equal(payload.slice(0, 4), "0100", "byte mode");
  const lengthBits = version < 10 ? 8 : 16;
  const length = parseInt(payload.slice(4, 4 + lengthBits), 2);
  const start = 4 + lengthBits;
  return new TextDecoder().decode(Uint8Array.from({ length }, (_, i) => parseInt(payload.slice(start + i * 8, start + i * 8 + 8), 2)));
}

const invoice = { source: "erp", invoiceType: "tax_invoice", status: "issued", currency: "INR", balanceDue: "1180.5000", invoiceNumber: "INV/26-27/000123" };
const payee = { upiId: "myshop@okaxis", payeeName: "My Shop & Sons" };

describe("UPI payment code", () => {
  it("asks for exactly the balance due, with every value encoded", () => {
    assert.equal(upiPaymentUri(invoice, payee), "upi://pay?pa=myshop@okaxis&pn=My%20Shop%20%26%20Sons&am=1180.50&cu=INR&tn=INV%2F26-27%2F000123");
    assert.equal(upiPaymentUri({ ...invoice, status: "partially_paid", balanceDue: "99999999.9900" }, payee).match(/am=([^&]+)/)[1], "99999999.99");
  });

  it("a payee name cannot add or change a parameter", () => {
    const uri = upiPaymentUri(invoice, { upiId: "myshop@okaxis", payeeName: "X&am=1&pa=thief@upi#" });
    const q = new URL(uri).searchParams;
    assert.deepEqual([q.getAll("pa"), q.getAll("am"), q.get("pn")], [["myshop@okaxis"], ["1180.50"], "X&am=1&pa=thief@upi#"]);
  });

  it("the screen says whether the PDF has the code, or only lacks a UPI ID", () => {
    assert.equal(upiQrState(invoice, payee), "active");
    assert.equal(upiQrState(invoice, { upiId: null, payeeName: "My Shop" }), "missing");
    for (const change of [{ status: "paid" }, { currency: "USD" }, { source: "marketplace" }, { invoiceType: "proforma" }])
      for (const upiId of [null, payee.upiId]) assert.equal(upiQrState({ ...invoice, ...change }, { ...payee, upiId }), null, JSON.stringify(change));
  });

  it("never appears on an invoice that must not be paid this way", () => {
    for (const change of [
      { status: "paid" }, { status: "void" }, { status: "draft" }, { balanceDue: "0.0000" }, { balanceDue: "0.0040" }, { currency: "USD" }, { currency: "AED" },
      { invoiceType: "proforma" }, { invoiceType: "delivery_challan" }, { source: "marketplace" },
    ]) assert.equal(upiQrForInvoice({ ...invoice, ...change }, payee), null, JSON.stringify(change));
    for (const upiId of [null, "", "nope", "a b@okaxis", "x@y&am=1"]) assert.equal(upiQrForInvoice(invoice, { ...payee, upiId }), null, String(upiId));
  });

  it("the matrix reads back as the same link, at several sizes", () => {
    const qr = upiQrForInvoice(invoice, payee);
    assert.equal(readQr(qr.matrix), qr.uri);
    assert.deepEqual(upiQrForInvoice(invoice, payee), qr, "same invoice, same code");
    const seen = new Set();
    for (const length of [60, 80, 100, 120, 145, 170, 205, 330]) {
      const text = "upi://pay?pa=".padEnd(length, "aZ9-é&").slice(0, length);
      const m = encodeQr(text);
      if (LEVEL_M[(m.length - 17) / 4]) {
        seen.add(m.length);
        assert.equal(readQr(m), text, `length ${length}`);
      }
    }
    assert.ok(seen.size >= 6, [...seen].join());
    assert.equal(encodeQr("x".repeat(2332)), null);
  });
});

describe("UPI ID in the business profile", () => {
  const base = {
    expectedUpdatedAt: NOW, expectedTaxProfileUpdatedAt: null, name: "Shop", legalName: "", supportEmail: "", supportPhone: "", address: {}, timezone: "Asia/Kolkata",
    weightUnit: "kg", dimensionUnit: "cm", invoiceFooter: "", baseCurrency: "INR", tax: {},
  };
  it("accepts real handles and refuses anything else", () => {
    for (const good of ["shop@okaxis", "9876543210@ybl", "my.shop-1_x@sbi"]) assert.ok(UPI_ID_PATTERN.test(good), good);
    for (const bad of ["shop", "@ybl", "s@ybl", "shop@y", "shop@ybl2", "shop@okaxis ", "shop@@ybl", "shop@ybl\n"]) assert.equal(UPI_ID_PATTERN.test(bad), false, JSON.stringify(bad));
    assert.deepEqual(codes(businessProfileUpdateSchema.safeParse({ ...base, upiId: "shop" })), ["upiId:invalid_upi_id"]);
  });
  it("left out means unchanged, empty means cleared", () => {
    const v = businessProfileUpdateSchema.parse(base);
    assert.deepEqual([v.upiId, v.upiPayeeName], [undefined, undefined]);
    const cleared = businessProfileUpdateSchema.parse({ ...base, upiId: "", upiPayeeName: " " });
    assert.deepEqual([cleared.upiId, cleared.upiPayeeName], [null, null]);
  });
});

const party = { name: "Shop", legalName: null, taxId: "27AAAAA0000A1Z5", email: null, phone: null, countryCode: "IN", address: {} };
const invoiceDto = {
  ...invoice, id: id(1), channel: "manual", orderId: id(2), buyerName: "Buyer", grandTotal: "1180.5000", amountPaid: "0.0000", amountCredited: "0.0000", amountRefunded: "0.0000",
  dueDate: "2026-12-01", issuedAt: NOW, hasPdf: false, updatedAt: NOW, b2bAccountId: null, posRegisterId: null, owedToBuyer: "0", buyer: { ...party, name: "Buyer" }, seller: party,
  placeOfSupply: "27", supplyType: "intra_state", reverseCharge: false, taxRegime: "IN_GST", pricesIncludeTax: false, subtotal: "1000.4200", taxTotal: "180.0800",
  discountTotal: "0", roundingAdjustment: "0", baseCurrency: "INR", exchangeRate: "1", baseGrandTotal: "1180.5000", taxBreakdown: [], irn: null, ewayBillNo: null, eway: {},
  taxLinesStatus: null, taxLinesError: null, creditTerms: null, notes: null, voidReason: null, voidedAt: null, items: [], payments: [], creditNotes: [],
};
const pdfText = (bytes) => Buffer.from(bytes).toString("latin1");

describe("documents", () => {
  it("an unpaid INR invoice carries the code on A4 and thermal paper; a paid one does not", () => {
    for (const render of [renderA4, renderThermal]) {
      const unpaid = pdfText(render(invoiceDocument(invoiceDto, "UTC", payee)));
      assert.match(unpaid, /Scan to pay by UPI/);
      assert.match(unpaid, /UPI ID: myshop@okaxis/);
      assert.ok((unpaid.match(/ m [\d.]+ [\d.]+ l /g) ?? []).length > 300, "drawn as vector squares");
      for (const change of [{ status: "paid", balanceDue: "0.0000" }, { currency: "USD" }, { status: "void" }]) {
        assert.doesNotMatch(pdfText(render(invoiceDocument({ ...invoiceDto, ...change }, "UTC", payee))), /UPI/);
      }
      assert.doesNotMatch(pdfText(render(invoiceDocument(invoiceDto, "UTC"))), /UPI/);
    }
  });

  it("the name on the code falls back to the seller on the invoice", () => {
    const model = invoiceDocument(invoiceDto, "UTC", { upiId: "myshop@okaxis", payeeName: null });
    assert.match(readQr(model.upiQr.matrix), /&pn=Shop&/);
  });

  it("a debit note prints supplier, order, batch, tax and exact totals", () => {
    const model = debitNoteDocument({
      number: "DN-000001", issuedAt: NOW, poNumber: "PO-000009", reason: "wrong_item", currency: "INR", baseCurrency: "INR", exchangeRate: "1", subtotal: "300.3000",
      taxTotal: "40.0500", grandTotal: "340.3500", baseGrandTotal: "340.3500", notes: "Handle with care", seller: { ...party, address: { line1: "1 Main Road", city: "Pune" } },
      supplier: { name: "Dairy Co", taxId: "27BBBBB0000B1Z5", contactName: null, email: null, phone: null, address: "Mumbai" },
      lines: [
        { lineNo: 1, sku: "MILK", name: "Milk", hsnSac: "0401", uom: "ea", batchNumber: "L1", expiryDate: "2027-01-31", quantity: "3.0000", unitCost: "33.3333", lineSubtotal: "100.0000", taxRate: "5.0000", taxAmount: "5.0000", lineTotal: "105.0000" },
        { lineNo: 2, sku: "BOX", name: "Box", hsnSac: null, uom: "kg", batchNumber: null, expiryDate: null, quantity: "1.0000", unitCost: "200.3000", lineSubtotal: "200.3000", taxRate: "17.5000", taxAmount: "35.0500", lineTotal: "235.3500" },
      ],
    });
    assert.deepEqual(model.rows.map((r) => [r.hsn, r.batch, r.qty, r.rate, r.total]), [["0401", "L1 / 2027-01-31", "3", "33.3333", "105.00"], ["", "", "1 kg", "200.30", "235.35"]]);
    assert.deepEqual(model.totals.map((t) => t.value), ["300.30", "40.05", "340.35"]);
    const text = pdfText(renderA4(model));
    for (const needle of ["DEBIT NOTE", "DN-000001", "PO-000009", "Dairy Co", "27BBBBB0000B1Z5", "27AAAAA0000A1Z5", "1 Main Road"]) assert.ok(text.includes(needle), needle);
  });
});

describe("returns desk inputs", () => {
  const line = { orderItemId: id(1), quantity: "1" };
  it("a line needs a real quantity and may be listed once", () => {
    const base = { orderId: id(9), reason: "Too small", items: [line], idempotencyKey: KEY };
    assert.ok(returnCreateSchema.safeParse(base).success);
    for (const quantity of ["0", "0.0000", "-1", "1e3", ""]) assert.equal(returnCreateSchema.safeParse({ ...base, items: [{ ...line, quantity }] }).success, false, quantity);
    assert.deepEqual(codes(returnCreateSchema.safeParse({ ...base, items: [line, line] })), ["items:duplicate_line"]);
    assert.equal(returnCreateSchema.safeParse({ ...base, tenantId: id(5) }).success, false, "no tenant id from the client");
    assert.equal(returnCreateSchema.safeParse({ ...base, items: [{ ...line, unitRefundAmount: "999" }] }).success, false, "no amount from the client");
    assert.equal(returnCreateSchema.safeParse({ ...base, idempotencyKey: "k".repeat(91) }).success, false, "room for the document suffixes");
  });

  it("grading needs something in hand, unless it only closes the return", () => {
    const base = { returnRequestId: id(1), expectedUpdatedAt: NOW, items: [{ itemId: id(2), goodQty: "0", damagedQty: "0" }], idempotencyKey: KEY };
    assert.deepEqual(codes(returnReceiveSchema.safeParse(base)), ["items:nothing_received_yet"]);
    assert.ok(returnReceiveSchema.safeParse({ ...base, complete: true, reason: "Never arrived" }).success);
    assert.ok(returnReceiveSchema.safeParse({ ...base, items: [{ itemId: id(2), goodQty: "0", damagedQty: "0.5" }] }).success);
  });

  it("every refund but cash needs its reference, and only cash uses a register", () => {
    const base = { invoiceId: id(1), method: "upi", idempotencyKey: KEY };
    assert.deepEqual(codes(orderRefundSchema.safeParse(base)), ["reference:required"]);
    for (const method of ["upi", "card", "bank_transfer"]) assert.ok(orderRefundSchema.safeParse({ ...base, method, reference: "UTR 4021/77" }).success, method);
    assert.deepEqual(codes(orderRefundSchema.safeParse({ ...base, reference: "=1+1;" })), ["reference:invalid_reference_utr"]);
    assert.deepEqual(codes(orderRefundSchema.safeParse({ ...base, reference: "UTR40217", registerId: id(3) })), ["registerId:invalid"]);
    assert.ok(orderRefundSchema.safeParse({ ...base, method: "cash", registerId: id(3) }).success);
    assert.deepEqual(codes(orderRefundSchema.safeParse({ ...base, method: "cash", reference: "UTR40217" })), ["reference:invalid"]);
    assert.deepEqual(codes(orderRefundSchema.safeParse({ ...base, reference: "UTR40217", amount: "0.00" })), ["amount:must_be_positive"]);
    assert.deepEqual(codes(orderRefundSchema.safeParse({ method: "cash", idempotencyKey: KEY })), ["invoiceId:required"]);
  });

  it("each resolution takes its own fields only", () => {
    const base = { returnRequestId: id(1), expectedUpdatedAt: NOW, idempotencyKey: KEY };
    assert.ok(returnResolveSchema.safeParse({ ...base, resolution: "refund" }).success);
    assert.deepEqual(codes(returnResolveSchema.safeParse({ ...base, resolution: "refund", amount: "5" })), ["method:required"]);
    assert.ok(returnResolveSchema.safeParse({ ...base, resolution: "exchange", lines: [{ productId: id(2), quantity: "1" }] }).success);
    assert.equal(returnResolveSchema.safeParse({ ...base, resolution: "exchange", method: "cash" }).success, false);
    assert.equal(returnResolveSchema.safeParse({ ...base, resolution: "marketplace_claim" }).success, false);
    assert.equal(returnResolveSchema.parse({ ...base, resolution: "marketplace_claim", claimedAmount: "10", claimReference: "" }).claimReference, null);
  });

  it("a reimbursement and its amount come together", () => {
    const base = { claimId: id(1), expectedUpdatedAt: NOW, idempotencyKey: KEY };
    assert.deepEqual(codes(claimUpdateSchema.safeParse({ ...base, status: "reimbursed" })), ["reimbursedAmount:required"]);
    assert.deepEqual(codes(claimUpdateSchema.safeParse({ ...base, status: "approved", reimbursedAmount: "5" })), ["reimbursedAmount:required"]);
    assert.ok(claimUpdateSchema.safeParse({ ...base, status: "reimbursed", reimbursedAmount: "5" }).success);
    assert.deepEqual([CLAIM_NEXT.rejected, CLAIM_NEXT.reimbursed], [[], []]);
  });
});

describe("batches of returned goods", () => {
  const two = { available: 20000n, damaged: 10000n };
  it("the only shipped batch is filled in, two are left to choose", () => {
    assert.deepEqual(arrivalRows("p", undefined, ["b1"], two).map((r) => [r.bucket, r.batchId, r.quantity]), [["available", "b1", "2"], ["damaged", "b1", "1"]]);
    assert.deepEqual(arrivalRows("p", undefined, ["b1", "b2"], two).map((r) => r.batchId), ["", ""]);
    const named = [newBatchRow({ bucket: "available", batchId: "b2", quantity: "2" })];
    assert.equal(arrivalRows("p", named, ["b1"], two), named);
  });
  it("damaged units without a batch are left to the server only when the order knows its batches", () => {
    const rows = arrivalRows("p", undefined, ["b1", "b2"], two).map((r) => (r.bucket === "available" ? { ...r, batchId: "b1" } : r));
    assert.deepEqual(arrivalPayload(rows, true).map((r) => r.bucket), ["available"]);
    assert.equal(arrivalPayload(rows, false).length, 2);
  });
});

describe("supplier return inputs", () => {
  const line = { productId: id(1), sourceBucket: "damaged", quantity: "2", unitCost: "10" };
  const base = { supplierId: id(2), warehouseId: id(3), reason: "damaged", lines: [line], idempotencyKey: KEY };
  it("the same stock goes on one line; two buckets are two lines", () => {
    assert.equal(supplierReturnCreateSchema.parse(base).lines[0].taxRate, "0");
    assert.deepEqual(codes(supplierReturnCreateSchema.safeParse({ ...base, lines: [line, line] })), ["lines:duplicate_line"]);
    assert.ok(supplierReturnCreateSchema.safeParse({ ...base, lines: [line, { ...line, sourceBucket: "available" }] }).success);
    for (const bad of [{ quantity: "0" }, { unitCost: "-1" }, { taxRate: "101" }, { sourceBucket: "reserved" }, { lineTotal: "1" }]) {
      assert.equal(supplierReturnCreateSchema.safeParse({ ...base, lines: [{ ...line, ...bad }] }).success, false, JSON.stringify(bad));
    }
    assert.equal(supplierReturnIssueSchema.safeParse({ supplierReturnId: id(1), expectedUpdatedAt: NOW, idempotencyKey: "k".repeat(91) }).success, false);
  });
});

describe("payment reminder text", () => {
  const facts = {
    invoiceNumber: "INV-7", dueDate: "2026-12-01", daysOverdue: 25, balanceDue: "118000.5000", currency: "INR", buyerName: "Asha", sellerName: "Shop", supportEmail: null, upiId: "myshop@okaxis",
  };
  it("names the invoice, date, days, balance and UPI ID", () => {
    const { subject, text } = reminderMessage(messages.paymentReminder, facts);
    assert.equal(subject, "Payment reminder: invoice INV-7 from Shop");
    for (const needle of ["Hello Asha,", "INV-7", "2026-12-01", "25 days", "INR 118,000.50", "myshop@okaxis"]) assert.ok(text.includes(needle), needle);
    assert.doesNotMatch(text, /[{}]|Questions/);
    assert.match(reminderMessage(messages.paymentReminder, { ...facts, daysOverdue: 1 }).text, / 1 day overdue/);
    assert.doesNotMatch(reminderMessage(messages.paymentReminder, { ...facts, upiId: null }).text, /UPI/);
  });
  it("a name cannot add lines or fill another placeholder", () => {
    const { subject, text } = reminderMessage(messages.paymentReminder, { ...facts, sellerName: "Shop\r\nBcc: x", buyerName: "{upiId}\u0000" });
    assert.doesNotMatch(subject, /[\r\n]/);
    assert.ok(text.startsWith("Hello {upiId},"));
  });
  it("WhatsApp opens the buyer's chat only when the country code is certain", () => {
    for (const [phone, country, want] of [
      ["+91 98765 43210", null, "919876543210"], ["98765-43210", "IN", "919876543210"], ["09876543210", "IN", "919876543210"], ["919876543210", "IN", "919876543210"],
      ["9876543210", "US", null], ["0044 20 7946 0958", "GB", "442079460958"], ["12345", "IN", null], [null, "IN", null], ["+0123456789", null, null],
    ]) assert.equal(whatsappNumber(phone, country), want, String(phone));
    assert.equal(whatsappReminderUrl("a&b\nc", null), "https://wa.me/?text=a%26b%0Ac");
  });
});

describe("Stage 4 messages", () => {
  it("covers every detail migration 038 raises for its own errors", () => {
    const file = readdirSync(new URL("../../supabase/migrations/", import.meta.url)).find((f) => f.startsWith("20260107000038"));
    const sql = read(`supabase/migrations/${file}`);
    const details = new Set([...sql.matchAll(/ERRCODE = 'OM0(?:57|58|59|66|67|44)',\s+DETAIL = '([a-z_]+)'/g)].map((m) => m[1]));
    details.delete("method"); // the form offers valid methods only
    for (const d of ["not_on_purchase_order", "exceeds_received"]) details.add(d);
    assert.ok(details.size >= 18, String(details.size));
    for (const d of details) assert.ok(messages.errors.detail[d], d);
    for (const e of ["return_state", "claim_state", "supplier_return_state", "reminder_cooldown", "reminder_unavailable"]) assert.ok(messages.errors[e], e);
  });
});
