import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { deflateSync } from "node:zlib";

import { buildQuoteDetail, buyerViewOfQuote, toPublicQuote } from "../../lib/crm/dto.ts";
import { endOfDayIso } from "../../lib/crm/end-of-day.ts";
import { evaluateMargin } from "../../lib/crm/margin-core.ts";
import { applyDiscounts, baseToDocument, DiscountError, resolveUnitPrice, tierForQuantity, toBase } from "../../lib/crm/price-core.ts";
import { quotationDocument } from "../../lib/crm/quote-document.ts";
import { createRateLimiter } from "../../lib/crm/rate-limit.ts";
import { generateQuoteToken, hashQuoteToken, isQuoteLinkShape, quoteLinkPath } from "../../lib/crm/token.ts";
import { toPdfImage } from "../../lib/documents/pdf-image.ts";
import { fromRegisteredAddress } from "../../lib/orders/dto.ts";
import { computeDocumentTax } from "../../lib/tax/engine.ts";
import { renderA4 } from "../../lib/documents/render.ts";

const FORBIDDEN = /cost|margin|internal|floor/i;

/** Every key of a nested value, so a leak is caught by name wherever it hides. */
function keysOf(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  }
  return out;
}

describe("price list quantity breaks", () => {
  const tiers = [
    { minQty: "50", unitPrice: "80" },
    { minQty: "1", unitPrice: "100" },
    { minQty: "10", unitPrice: "90.5" },
  ];
  it("takes the highest break the quantity reaches, whatever the order", () => {
    assert.equal(tierForQuantity(tiers, "1").unitPrice, "100");
    assert.equal(tierForQuantity(tiers, "9.999").unitPrice, "100");
    assert.equal(tierForQuantity(tiers, "10").unitPrice, "90.5");
    assert.equal(tierForQuantity(tiers, "49").unitPrice, "90.5");
    assert.equal(tierForQuantity(tiers, "5000").unitPrice, "80");
    assert.equal(tierForQuantity(tiers, "0.5"), null);
    assert.equal(tierForQuantity([], "5"), null);
  });

  const base = { quantity: "10", tiers, catalogPrice: "120", currency: "INR", rate: "1" };
  it("resolves list, then catalog, then nothing", () => {
    assert.deepEqual(resolveUnitPrice(base), { unitPrice: "90.50", source: "price_list", listUnitPrice: "90.50" });
    assert.deepEqual(resolveUnitPrice({ ...base, tiers: [] }), { unitPrice: "120.00", source: "catalog", listUnitPrice: "120.00" });
    assert.equal(resolveUnitPrice({ ...base, tiers: [], catalogPrice: null }), null);
  });
  it("keeps the standard price next to a per-line override", () => {
    assert.deepEqual(resolveUnitPrice({ ...base, override: "85" }), { unitPrice: "85", source: "override", listUnitPrice: "90.50" });
    assert.equal(resolveUnitPrice({ ...base, override: "90.5" }).source, "price_list");
    assert.equal(resolveUnitPrice({ ...base, tiers: [], catalogPrice: null, override: "5" }).listUnitPrice, null);
  });
  it("converts catalog prices at the locked rate in the document's minor units", () => {
    assert.equal(baseToDocument("8350", "83.5", "USD"), "100.00");
    assert.equal(baseToDocument("100", "83.5", "USD"), "1.20");
    assert.equal(baseToDocument("100", "0.55", "JPY"), "182");
    assert.equal(toBase("100.00", "83.5", "INR"), "8350.00");
  });
});

describe("discounts", () => {
  it("apportions the overall discount exactly", () => {
    const lines = [1, 2, 3].map(() => ({ quantity: "1", unitPrice: "33.33" }));
    const out = applyDiscounts(lines, { type: "amount", value: "10" }, "INR");
    assert.deepEqual(out, ["3.34", "3.33", "3.33"]);
  });
  it("applies the line discount first, then the overall one", () => {
    const out = applyDiscounts(
      [{ quantity: "2", unitPrice: "100", discount: { type: "percent", value: "10" } }, { quantity: "1", unitPrice: "20" }],
      { type: "percent", value: "50" },
      "INR"
    );
    assert.deepEqual(out, ["110.00", "10.00"]);
  });
  it("allows 100% and refuses more than the amount", () => {
    const line = { quantity: "1", unitPrice: "10" };
    assert.deepEqual(applyDiscounts([line], { type: "percent", value: "100" }, "INR"), ["10.00"]);
    assert.throws(() => applyDiscounts([line], { type: "amount", value: "10.01" }, "INR"), DiscountError);
    assert.throws(() => applyDiscounts([{ ...line, discount: { type: "amount", value: "11" } }], undefined, "INR"), DiscountError);
  });
});

describe("margin floor", () => {
  const line = { productId: "p", quantity: "1", taxableValue: "100", taxRate: "18", costPrice: "90", catalogPrice: "120" };
  const run = (lines, extra = {}) => evaluateMargin({ lines, rate: "1", minMarginPct: "10", pricesIncludeTax: false, ...extra });
  it("is ok at the floor and below it one step under", () => {
    assert.equal(run([line]).status, "ok");
    assert.equal(run([line]).marginPct, "10.0000");
    assert.equal(run([{ ...line, costPrice: "90.01" }]).status, "below_floor");
  });
  it("flags one bad line even when the total is healthy", () => {
    const r = run([{ ...line, costPrice: "1" }, { ...line, costPrice: "99" }]);
    assert.equal(r.status, "below_floor");
    assert.equal(r.marginPct, "50.0000");
    assert.deepEqual(r.lines.map((l) => l.belowFloor), [false, true]);
  });
  it("uses the locked rate, not the document number", () => {
    const usd = { ...line, taxableValue: "1", costPrice: "90" };
    assert.equal(run([usd], { rate: "100" }).status, "ok");
    assert.equal(run([usd], { rate: "99" }).status, "below_floor");
  });
  it("sends unknown costs below catalog price to a manager and ignores service lines", () => {
    assert.equal(run([{ ...line, costPrice: null, taxableValue: "120" }]).status, "ok");
    assert.equal(run([{ ...line, costPrice: null }]).status, "below_floor");
    assert.equal(run([{ ...line, costPrice: null, catalogPrice: null }]).status, "below_floor");
    assert.equal(run([{ ...line, productId: null, costPrice: null, catalogPrice: null }]).status, "ok");
  });
  it("flags a giveaway", () => {
    assert.equal(run([{ ...line, taxableValue: "0" }]).status, "below_floor");
  });
});

describe("staff and sales rep DTOs", () => {
  const quoteLine = {
    id: "l1", lineNo: 1, productId: "p", sku: "SKU", description: "Tee", hsnSac: "6109", uom: "ea", quantity: "2", mrp: "150",
    listUnitPrice: "120", priceSource: "override", unitPrice: "100", discount: "0", taxableValue: "200", taxRate: "18",
    taxAmount: "36", taxComponents: [], lineTotal: "236",
  };
  const header = { status: "draft", marginStatus: "below_floor", requiresMarginApproval: true, taxBreakdown: [], revisions: [] };

  it("gives a manager the exact cost and margin", () => {
    const d = buildQuoteDetail(header, [quoteLine], {
      margins: [{ itemId: null, costPrice: "190", marginPct: "5" }, { itemId: "l1", costPrice: "95", marginPct: "5" }],
      minMarginPct: "10",
    });
    assert.equal(d.view, "staff");
    assert.deepEqual([d.costTotal, d.marginPct, d.minMarginPct, d.lines[0].costPrice], ["190", "5", "10", "95"]);
  });
  it("gives a sales rep only the status, even if a query returned more", () => {
    const d = buildQuoteDetail(header, [{ ...quoteLine, costPrice: "95", marginPct: "5", cost_price: "95" }], null);
    assert.equal(d.view, "restricted");
    const leaked = [...keysOf(d)].filter((k) => FORBIDDEN.test(k)).sort();
    assert.deepEqual(leaked, ["marginStatus", "requiresMarginApproval"]);
    assert.ok(!JSON.stringify(d).includes('"95"'));
  });
});

const payload = {
  state: "open", quote_number: "QT-000007", revision: 2, sent_at: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z",
  accepted_at: null, accepted_by_name: null, buyer_message: null,
  seller: { name: "Acme", legal_name: "Acme Pvt Ltd", country_code: "IN", tax_id: "27AAAAA0000A1Z5", footer: "Thanks", margin_pct: "SECRET",
    address: { line1: "7 Mill Road", city: "Pune", postal_code: "411001", country_code: "IN" }, support_email: "help@acme.test", support_phone: "+91 20 1234" },
  buyer: { name: "Buyer Co", cost_price: "SECRET" },
  billing_address: { line1: "1 Road", city: "Pune" }, shipping_address: {},
  currency: "INR", tax_regime: "IN_GST", prices_include_tax: false, reverse_charge: false, place_of_supply: "27",
  buyer_notes: "Hello", internal_notes: "SECRET", terms: "Net 15", show_images: true, show_mrp: true,
  subtotal: "200.00", discount_total: "0", tax_total: "36.00", rounding_adjustment: "0", grand_total: "236.00",
  cost_total: "SECRET", margin_pct: "SECRET", min_margin_pct: "SECRET",
  tax_breakdown: [{ code: "CGST", rate: "9", taxable_value: "200", amount: "18.00" }, { code: "SGST", rate: "9", taxable_value: "200", amount: "18.00" }],
  lines: [{
    line_no: 1, sku: "SKU", description: "Cotton tee", hsn_sac: "6109", uom: "ea", quantity: "2", mrp: "150.00", unit_price: "100.00",
    discount: "0", taxable_value: "200", tax_rate: "18", tax_amount: "36", line_total: "236", cost_price: "SECRET", margin_pct: "SECRET",
  }],
  server: { tenant_id: "t1", timezone: "Asia/Kolkata", logo_path: null, images: [{ line_no: 1, path: "t1/p/x.jpg" }] },
};

describe("buyer DTO", () => {
  it("drops every internal field the database might ever add", () => {
    const { quote, server } = toPublicQuote(payload);
    assert.deepEqual([...keysOf(quote)].filter((k) => FORBIDDEN.test(k) || /tenant|server|path/i.test(k)), []);
    assert.ok(!JSON.stringify(quote).includes("SECRET"));
    assert.equal(quote.grandTotal, "236.00");
    assert.equal(quote.lines[0].mrp, "150.00");
    assert.equal(server.tenantId, "t1");
  });
  it("shows no prices once expired", () => {
    const { quote } = toPublicQuote({ ...payload, state: "expired" });
    assert.deepEqual(Object.keys(quote).sort(), ["expiresAt", "quoteNumber", "seller", "state"]);
  });
  it("survives a malformed payload", () => {
    for (const bad of [null, 5, [], { lines: "x" }]) assert.equal(toPublicQuote(bad).quote.lines.length, 0);
  });
  it("strips a manager's quote to the same buyer shape", () => {
    const { quote } = toPublicQuote(payload);
    const staff = {
      ...quote, view: "staff", status: "sent", costTotal: "SECRET", marginPct: "SECRET", internalNotes: "SECRET",
      lines: quote.lines.map((l) => ({ ...l, costPrice: "SECRET", marginPct: "SECRET" })),
    };
    const view = buyerViewOfQuote(staff, quote.seller);
    assert.ok(!JSON.stringify(view).includes("SECRET"));
    assert.deepEqual(Object.keys(view).sort(), Object.keys(quote).sort());
    assert.deepEqual(Object.keys(view.lines[0]).sort(), Object.keys(quote.lines[0]).sort());
  });
});

describe("public link tokens", () => {
  it("are 256-bit, unique and stored only as a SHA-256 hash", () => {
    const seen = new Set();
    for (let i = 0; i < 200; i += 1) {
      const { token, hash } = generateQuoteToken();
      assert.equal(Buffer.from(token, "base64url").length, 32);
      assert.match(hash, /^[0-9a-f]{64}$/);
      assert.equal(hash, createHash("sha256").update(token).digest("hex"));
      assert.ok(!hash.includes(token));
      seen.add(token);
    }
    assert.equal(seen.size, 200);
    assert.notEqual(hashQuoteToken("a"), hashQuoteToken("b"));
  });
  it("rejects malformed links before any lookup", () => {
    const { token } = generateQuoteToken();
    assert.ok(isQuoteLinkShape("acme-1", token));
    assert.equal(quoteLinkPath("acme-1", token), `/quote/acme-1/${token}`);
    for (const [slug, t] of [["acme", token.slice(1)], ["acme", `${token}x`], ["acme", "' or 1=1--"], ["../x", token], ["ACME", token], ["", token]]) {
      assert.ok(!isQuoteLinkShape(slug, t), `${slug} ${t}`);
    }
  });
  it("rate limiter blocks a key, recovers after the window and stays bounded", () => {
    const rl = createRateLimiter({ max: 2, windowMs: 1000, maxKeys: 2 });
    assert.deepEqual([rl.take("a", 0), rl.take("a", 1), rl.take("a", 2), rl.take("b", 2)], [true, true, false, true]);
    assert.ok(rl.take("a", 1001));
    rl.take("c", 1002);
    rl.take("d", 1003);
    assert.ok(rl.take("b", 1004));
  });
});

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------
function pngChunk(type, body) {
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  body.copy(out, 8);
  return out; // The decoder does not read the CRC.
}
function png(width, height, pixel) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: width }, () => Buffer.from(pixel))]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("quotation PDF", () => {
  const { quote } = toPublicQuote(payload);
  it("has MRP next to the buyer price, the tax split and nothing internal", () => {
    const model = quotationDocument(quote, { timeZone: "Asia/Kolkata" });
    const labels = model.columns.map((c) => c.label);
    assert.ok(labels.includes("MRP") && labels.includes("Your price") && labels.includes("HSN/SAC"));
    assert.deepEqual(model.totals.map((t) => t.label), ["Taxable value", "CGST", "SGST", "Total (INR)"]);
    assert.ok(Math.abs(model.columns.reduce((s, c) => s + c.width, 0) - 1) < 1e-9);
    assert.ok(!FORBIDDEN.test(JSON.stringify(model)));
    assert.equal(model.footer, "Thanks");
    assert.deepEqual(model.seller.lines, ["Acme Pvt Ltd", "7 Mill Road, Pune, 411001, IN", "Tax ID: 27AAAAA0000A1Z5", "help@acme.test | +91 20 1234"]);
    // A workspace without a registered address keeps showing its country.
    const bare = { ...quote, seller: { ...quote.seller, address: fromRegisteredAddress({ countryCode: "IN" }), supportEmail: null, supportPhone: null } };
    assert.deepEqual(quotationDocument(bare).seller.lines, ["Acme Pvt Ltd", "IN", "Tax ID: 27AAAAA0000A1Z5"]);
    const hidden = quotationDocument({ ...quote, showMrp: false });
    assert.ok(!hidden.columns.some((c) => c.key === "mrp"));
  });
  it("embeds thumbnails and keeps a valid cross-reference table", () => {
    const image = toPdfImage(png(4, 4, [255, 0, 0, 128]));
    assert.ok(image);
    const bytes = Buffer.from(renderA4(quotationDocument(quote, { images: new Map([[1, image]]) })));
    const text = bytes.toString("latin1");
    assert.ok(text.startsWith("%PDF-"));
    assert.ok(text.includes("/Subtype /Image"));
    const start = Number(/startxref\s+(\d+)/.exec(text)[1]);
    assert.equal(text.slice(start, start + 4), "xref");
    const offsets = [...text.slice(start).matchAll(/^(\d{10}) \d{5} n/gm)].map((m) => Number(m[1]));
    assert.ok(offsets.length > 4);
    offsets.forEach((o, i) => assert.ok(text.startsWith(`${i + 1} 0 obj`, o), `object ${i + 1}`));
  });
  it("paginates a 200-line quote", () => {
    const lines = Array.from({ length: 200 }, (_, i) => ({ ...quote.lines[0], lineNo: i + 1 }));
    const text = Buffer.from(renderA4(quotationDocument({ ...quote, lines }))).toString("latin1");
    assert.ok((text.match(/\/Type \/Page\b/g) ?? []).length > 1);
  });
  it("skips images it cannot read instead of failing", () => {
    const good = png(4, 4, [0, 0, 0, 255]);
    const bomb = Buffer.from(good);
    bomb.writeUInt32BE(60000, 16);
    bomb.writeUInt32BE(60000, 20);
    const bad = [Buffer.alloc(0), Buffer.from("RIFFxxxxWEBPVP8 "), good.subarray(0, 50), bomb, Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0])];
    for (const b of bad) assert.equal(toPdfImage(b), null);
  });
});

describe("quotation vs invoice tax parity", () => {
  const profile = { regime: "IN_GST", sellerCountry: "IN", sellerRegion: "27", pricesIncludeTax: false, config: { default_rate: "18" } };
  const ctx = { currency: "INR", placeOfSupply: "27" };
  it("an invoice built from the stored quote lines totals exactly as the quote did", () => {
    const draft = [
      { quantity: "10", unitPrice: "333.33", discount: "12.5" },
      { quantity: "3", unitPrice: "0.07" },
    ];
    const quoted = computeDocumentTax(profile, ctx, draft);
    // Conversion copies the stored line figures; nothing is re-read from a price list or catalog.
    const stored = quoted.lines.map((l) => ({ quantity: l.quantity, unitPrice: l.unit_price, discount: l.discount }));
    const invoiced = computeDocumentTax(profile, ctx, stored);
    assert.deepEqual(invoiced.totals, quoted.totals);
    assert.deepEqual(invoiced.lines.map((l) => l.tax_components), quoted.lines.map((l) => l.tax_components));
  });
});

describe("quote expiry date", () => {
  it("ends the picked day in the workspace time zone, across offsets and daylight saving", () => {
    assert.equal(endOfDayIso("2026-03-10", "Asia/Kolkata"), "2026-03-10T18:29:59.000Z");
    assert.equal(endOfDayIso("2026-03-10", "UTC"), "2026-03-10T23:59:59.000Z");
    assert.equal(endOfDayIso("2026-03-08", "America/New_York"), "2026-03-09T03:59:59.000Z");
    assert.equal(endOfDayIso("2026-11-01", "America/New_York"), "2026-11-02T04:59:59.000Z");
  });
});
