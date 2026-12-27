import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { normalizeCategory } from "../../lib/catalog/category.ts";
import {
  CATALOG_IMPORT_HEADERS,
  CATALOG_IMPORT_MAX_ROWS,
  CatalogImportFileFailure,
  catalogImportKeySchema,
  parseCatalogImport,
  parseCsv,
  sampleCatalogImportRows,
  toRpcRows,
} from "../../lib/catalog/csv-import.ts";
import { businessProfileUpdateSchema, myProfileUpdateSchema } from "../../lib/tenant/business-profile.ts";
import { planSwitchBlockedReason } from "../../lib/tenant/plan-rules.ts";
import {
  gstinCheckDigit,
  isValidGstin,
  taxIdKindFor,
  validateTaxRegistration,
} from "../../lib/tenant/tax-registration.ts";

const HEADER = CATALOG_IMPORT_HEADERS.join(",");
const csv = (...lines) => [HEADER, ...lines].join("\r\n");

describe("normalizeCategory", () => {
  it("title-cases words and canonicalises case", () => {
    assert.equal(normalizeCategory("cat"), "Cat");
    assert.equal(normalizeCategory("CAT"), "Cat");
    assert.equal(normalizeCategory("cAt"), "Cat");
    assert.equal(normalizeCategory("cat dog"), "Cat Dog");
  });
  it("trims and collapses whitespace (tabs, newlines, NBSP)", () => {
    assert.equal(normalizeCategory("  home   &  kitchen "), "Home & Kitchen");
    assert.equal(normalizeCategory("home\t\n kitchen"), "Home Kitchen");
    assert.equal(normalizeCategory("\u00a0toys\u00a0"), "Toys");
  });
  it("keeps apostrophes inside a word and capitalises after hyphen / slash", () => {
    assert.equal(normalizeCategory("men's wear"), "Men's Wear");
    assert.equal(normalizeCategory("MEN’S WEAR"), "Men’s Wear");
    assert.equal(normalizeCategory("t-shirts"), "T-Shirts");
    assert.equal(normalizeCategory("home/garden"), "Home/Garden");
    assert.equal(normalizeCategory("3d printers"), "3d Printers");
  });
  it("is idempotent and maps empty to null", () => {
    for (const v of ["Home & Kitchen", "Men's Wear", "T-Shirts", "Électronique grand public"]) {
      assert.equal(normalizeCategory(normalizeCategory(v)), normalizeCategory(v));
    }
    assert.equal(normalizeCategory(""), null);
    assert.equal(normalizeCategory("   "), null);
    assert.equal(normalizeCategory(null), null);
    assert.equal(normalizeCategory("électronique"), "Électronique");
  });
});

describe("parseCsv", () => {
  it("handles BOM, quotes, embedded commas / quotes / newlines, CRLF and blank lines", () => {
    const rows = parseCsv('\uFEFFa,b\r\n"x, y","say ""hi"""\n\n"multi\nline",z\r\n');
    assert.deepEqual(rows, [["a", "b"], ["x, y", 'say "hi"'], ["multi\nline", "z"]]);
  });
  it("rejects unterminated quotes, binary and row floods", () => {
    assert.throws(() => parseCsv('a\n"open'), /unterminated_quote/);
    assert.throws(() => parseCsv("a\u0000b"), /binary/);
    assert.throws(() => parseCsv("a\n1\n2\n3", 3), /too_many_rows/);
  });
});

describe("parseCatalogImport", () => {
  it("accepts a new-SKU row and an existing-SKU stock-only row", () => {
    const out = parseCatalogImport(
      csv(
        "NEW-1,Cotton Tee,  men's   wear ,,EA,10.5,20,15,,0.25,wh-01,5,Opening",
        "OLD-1,,,,,,,,,,WH-01,40,Supplier delivery"
      )
    );
    assert.equal(out.invalid.length, 0);
    assert.equal(out.totalRows, 2);
    const [a, b] = out.rows;
    assert.equal(a.row, 1);
    assert.equal(a.category, "Men's Wear");
    assert.equal(a.unit_of_measure, "ea");
    assert.equal(a.warehouse_code, "WH-01");
    assert.equal(a.stock_qty, "5");
    assert.equal(b.name, null);
    assert.equal(b.selling_price, null);
    assert.equal(b.stock_qty, "40");
    const rpc = toRpcRows(out.rows);
    assert.deepEqual(Object.keys(rpc[0]).sort(), [
      "barcode", "category", "cost_price", "mrp", "name", "reason", "row", "selling_price", "sku",
      "stock_qty", "tax_code", "uom", "warehouse_code", "weight_kg",
    ].concat("bundle_items", "batch_number", "expiry_date", "mfg_date", "type").sort());
  });

  it("accepts a header subset in any order (sku required)", () => {
    const out = parseCatalogImport("stock_qty,SKU,warehouse_code\n3,OLD-1,W1");
    assert.equal(out.rows[0].sku, "OLD-1");
    assert.equal(out.rows[0].name, null);
    assert.throws(() => parseCatalogImport("name\nx"), (e) => e instanceof CatalogImportFileFailure && e.code === "missing_sku_column");
    assert.throws(() => parseCatalogImport("sku,price\nA,1"), (e) => e.code === "unknown_column" && e.column === "price");
    assert.throws(() => parseCatalogImport("sku,sku\nA,B"), (e) => e.code === "duplicate_column");
    assert.throws(() => parseCatalogImport("sku\n"), (e) => e.code === "no_data_rows");
  });

  it("rejects formula injection, invalid decimals and non-positive stock per row", () => {
    const out = parseCatalogImport(
      csv(
        "A1,=HYPERLINK(\"x\"),,,,,,10,,,,,",
        "A2,Name,,,,1.23456,,10,,,,,",
        "A3,Name,,,,,,10,,,,-4,",
        "A4,Name,,,,,,10,,,,0,",
        "A5,Name,,,,,,1e3,,,,,",
        "@A6,Name,,,,,,10,,,,,",
        "A7,Name,,,,,,10,,,,0.00001,",
        "A8,Name,,,,,,10,,,,2,+cmd"
      )
    );
    const codes = Object.fromEntries(out.invalid.map((r) => [r.row, r.errors.map((e) => `${e.field}:${e.code}`)]));
    assert.deepEqual(codes[1], ["name:formula_injection"]);
    assert.deepEqual(codes[2], ["cost_price:invalid_decimal"]);
    assert.deepEqual(codes[3], ["stock_qty:stock_qty_negative"]);
    assert.deepEqual(codes[4], ["stock_qty:stock_qty_not_positive"]);
    assert.deepEqual(codes[5], ["selling_price:invalid_decimal"]);
    assert.deepEqual(codes[6], ["sku:formula_injection"]);
    assert.deepEqual(codes[7], ["stock_qty:invalid_decimal"]);
    assert.deepEqual(codes[8], ["reason:formula_injection"]);
    assert.equal(out.rows.length, 0);
    assert.equal(out.invalid[0].sku, "A1");
  });

  it("flags duplicate (sku, warehouse) pairs but allows the same SKU in two warehouses", () => {
    const out = parseCatalogImport(csv("S1,,,,,,,,,,W1,1,", "S1,,,,,,,,,,W2,1,", "S1,,,,,,,,,,w1,2,"));
    assert.equal(out.rows.length, 2);
    assert.deepEqual(out.invalid.map((r) => [r.row, r.errors[0].code]), [[3, "duplicate_row"]]);
  });

  it("enforces the row and byte caps", () => {
    const many = [HEADER, ...Array.from({ length: CATALOG_IMPORT_MAX_ROWS + 1 }, (_, i) => `S${i},,,,,,,,,,,1,`)].join("\n");
    assert.throws(() => parseCatalogImport(many), (e) => e.code === "too_many_rows");
    const exactly = [HEADER, ...Array.from({ length: CATALOG_IMPORT_MAX_ROWS }, (_, i) => `S${i},,,,,,,,,,,1,`)].join("\n");
    assert.equal(parseCatalogImport(exactly).rows.length, CATALOG_IMPORT_MAX_ROWS);
    const huge = `sku,name\nA,${"x".repeat(2 * 1024 * 1024)}`;
    assert.throws(() => parseCatalogImport(huge), (e) => e.code === "too_large");
  });

  it("rejects extra cells beyond the header", () => {
    const out = parseCatalogImport("sku,stock_qty\nA,1,surprise");
    assert.equal(out.invalid[0].errors[0].code, "too_many_cells");
  });

  it("sample rows round-trip through the importer", () => {
    const sample = sampleCatalogImportRows("WH-MUM-01");
    const text = [HEADER, ...sample.map((r) => CATALOG_IMPORT_HEADERS.map((h) => r[h]).join(","))].join("\r\n");
    const out = parseCatalogImport("\uFEFF" + text);
    assert.equal(out.invalid.length, 0);
    // Selling items, a stock-only row, an associated item, a service and a Product.
    assert.equal(out.rows.length, 6);
    const stockOnly = out.rows[2];
    assert.equal(stockOnly.name, null);
    assert.equal(stockOnly.stock_qty, "40");
    assert.equal(stockOnly.warehouse_code, "WH-MUM-01");
  });

  it("batch keys leave room for the per-row stock key suffix", () => {
    assert.ok(catalogImportKeySchema.safeParse("csv:" + "a".repeat(96)).success);
    assert.ok(!catalogImportKeySchema.safeParse("csv:" + "a".repeat(97)).success);
    assert.ok(!catalogImportKeySchema.safeParse("short").success);
  });
});

describe("tax registration", () => {
  it("validates GSTIN format, checksum and state code", () => {
    assert.equal(gstinCheckDigit("27AAPFU0939F1Z"), "V");
    assert.ok(isValidGstin("27AAPFU0939F1ZV"));
    assert.ok(isValidGstin("27AABCF1234A1ZE"));
    assert.ok(!isValidGstin("27AABCF1234A1Z5"));
    const base = { regime: "IN_GST", countryCode: "IN", homeRegion: null, eori: null };
    assert.deepEqual(validateTaxRegistration({ ...base, taxId: "27aapfu0939f1zv" }), {
      ok: true,
      value: { taxId: "27AAPFU0939F1ZV", homeRegion: "27", eori: null },
    });
    assert.deepEqual(validateTaxRegistration({ ...base, taxId: "27AAPFU0939F1ZX" }), {
      ok: false,
      errors: { taxId: "invalid_gstin_checksum" },
    });
    assert.deepEqual(validateTaxRegistration({ ...base, taxId: "GB123456789" }).errors, { taxId: "invalid_gstin" });
    assert.deepEqual(validateTaxRegistration({ ...base, taxId: "27AAPFU0939F1ZV", homeRegion: "29" }).errors, {
      homeRegion: "gstin_state_mismatch",
    });
    assert.deepEqual(validateTaxRegistration({ ...base, taxId: null, homeRegion: "99" }).errors, {
      homeRegion: "invalid_state_code",
    });
    // EORI is ignored for India.
    assert.equal(validateTaxRegistration({ ...base, taxId: null, eori: "GB123456789000" }).value.eori, null);
  });

  it("applies UK / EU VAT and EORI rules, never GSTIN rules", () => {
    const uk = { regime: "UK_VAT", countryCode: "GB", homeRegion: null, eori: null };
    assert.equal(validateTaxRegistration({ ...uk, taxId: "123 4567 89" }).value.taxId, "GB123456789");
    assert.equal(validateTaxRegistration({ ...uk, taxId: "27AAPFU0939F1ZV" }).errors.taxId, "invalid_vat");
    assert.equal(validateTaxRegistration({ ...uk, taxId: null, eori: "GB123456789000" }).value.eori, "GB123456789000");
    assert.equal(validateTaxRegistration({ ...uk, taxId: null, eori: "GB1" }).errors.eori, "invalid_eori");
    const de = { regime: "EU_VAT", countryCode: "DE", homeRegion: null, eori: null };
    assert.equal(validateTaxRegistration({ ...de, taxId: "123456789" }).value.taxId, "DE123456789");
    assert.equal(validateTaxRegistration({ ...de, taxId: null, eori: "FR1234" }).errors.eori, "invalid_eori");
    const gr = { regime: "EU_VAT", countryCode: "GR", homeRegion: null, eori: null };
    assert.equal(validateTaxRegistration({ ...gr, taxId: "123456789" }).value.taxId, "EL123456789");
  });

  it("applies TRN, EIN, BN and generic rules", () => {
    const ae = { regime: "AE_VAT", countryCode: "AE", homeRegion: null, eori: null };
    assert.ok(validateTaxRegistration({ ...ae, taxId: "100123456700003" }).ok);
    assert.equal(validateTaxRegistration({ ...ae, taxId: "12345" }).errors.taxId, "invalid_trn");
    const us = { regime: "US_SALES_TAX", countryCode: "US", homeRegion: "ny", eori: null };
    assert.deepEqual(validateTaxRegistration({ ...us, taxId: "123456789" }).value, {
      taxId: "12-3456789",
      homeRegion: "NY",
      eori: null,
    });
    const ca = { regime: "CA_SALES_TAX", countryCode: "CA", homeRegion: "ON", eori: null };
    assert.ok(validateTaxRegistration({ ...ca, taxId: "123456789RT0001" }).ok);
    const custom = { regime: "CUSTOM", countryCode: "AU", homeRegion: "NSW", eori: null };
    const r = validateTaxRegistration({ ...custom, taxId: "ABN 51 824 753 556" });
    assert.deepEqual(r.value, { taxId: "ABN 51 824 753 556", homeRegion: null, eori: null });
    assert.equal(validateTaxRegistration({ ...custom, taxId: "<script>" }).errors.taxId, "invalid_tax_id");
    assert.equal(taxIdKindFor("IN_GST"), "gstin");
    assert.equal(taxIdKindFor("GCC_VAT"), "trn");
    assert.equal(taxIdKindFor("NONE"), "tax_id");
  });
});

describe("business profile schemas", () => {
  const valid = {
    expectedUpdatedAt: "2026-12-22T10:00:00.000Z",
    expectedTaxProfileUpdatedAt: null,
    name: "Founder Retail",
    legalName: "",
    supportEmail: "help@example.com",
    supportPhone: "+91 98200 00000",
    address: { line1: "1 Main Road", line2: "", city: "Mumbai", region: "MH", postalCode: "400001" },
    timezone: "Asia/Kolkata",
    weightUnit: "kg",
    dimensionUnit: "cm",
    invoiceFooter: "",
    baseCurrency: "INR",
    tax: { taxId: "", homeRegion: "", eori: "" },
  };
  it("normalises blanks to null and rejects bad contact fields", () => {
    const ok = businessProfileUpdateSchema.parse(valid);
    assert.equal(ok.legalName, null);
    assert.equal(ok.address.line2, null);
    assert.equal(ok.tax.taxId, null);
    for (const patch of [
      { supportEmail: "not-an-email" },
      { supportPhone: "call me" },
      { timezone: "Mars/Olympus" },
      { baseCurrency: "XYZ" },
      { name: "x" },
      { address: { ...valid.address, postalCode: "<b>" } },
      { invoiceFooter: "a\u0007b" },
    ]) {
      assert.equal(businessProfileUpdateSchema.safeParse({ ...valid, ...patch }).success, false, JSON.stringify(patch));
    }
  });
  it("my profile accepts a trimmed display name only", () => {
    assert.deepEqual(myProfileUpdateSchema.parse({ fullName: "  Asha Rao " }), { fullName: "Asha Rao" });
    assert.equal(myProfileUpdateSchema.safeParse({ fullName: "   " }).success, false);
    // Unknown keys (role / tenant) are stripped, never applied.
    assert.deepEqual(myProfileUpdateSchema.parse({ fullName: "A", role: "tenant_admin", tenantId: "x" }), { fullName: "A" });
  });
});

describe("plan switch rules", () => {
  const growthActive = { code: "growth", status: "active", isInternal: false, tierRank: 2 };
  it("blocks downgrades, the current plan, internal plans and live-billing workspaces", () => {
    assert.equal(planSwitchBlockedReason({ code: "starter", tierRank: 1 }, growthActive, true), "downgrade_blocked");
    assert.equal(planSwitchBlockedReason({ code: "growth", tierRank: 2 }, growthActive, true), "current");
    assert.equal(planSwitchBlockedReason({ code: "scale", tierRank: 3 }, growthActive, true), null);
    assert.equal(planSwitchBlockedReason({ code: "scale", tierRank: 3 }, growthActive, false), "live_billing_required");
    assert.equal(planSwitchBlockedReason({ code: "starter", tierRank: 1 }, growthActive, false), "downgrade_blocked");
    assert.equal(
      planSwitchBlockedReason({ code: "scale", tierRank: 3 }, { code: "founder_internal", status: "active", isInternal: true, tierRank: 0 }, true),
      "platform_managed"
    );
    assert.equal(planSwitchBlockedReason({ code: "scale", tierRank: 3 }, null, true), "no_subscription");
    // A trial of the same plan can still be activated.
    assert.equal(planSwitchBlockedReason({ code: "starter", tierRank: 1 }, { ...growthActive, code: "starter", status: "trialing", tierRank: 1 }, true), null);
  });
});
