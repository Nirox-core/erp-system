import assert from "node:assert/strict";
import { test } from "node:test";

import {
  convert,
  currencyMinorUnits,
  divRound,
  formatUnits,
  isCurrencyExact,
  parseRate10,
  parseUnits,
  roundToCurrency,
} from "../../lib/money/decimal.ts";
import { TaxEngineError, computeDocumentTax,
  knownTaxCode, taxBreakdown, zatcaQrPayload } from "../../lib/tax/engine.ts";

const IN_PROFILE = {
  regime: "IN_GST",
  pricesIncludeTax: false,
  sellerCountry: "IN",
  config: { home_region: "27", default_rate: "18", rates: { GST5: "5", GST12: "12", ZERO: "0" }, cash_rounding: "1" },
};

/** Re-implements the SQL invariants of app.doc_validate_lines / app.doc_check_totals. */
function assertSqlInvariants(result, currency, inclusive) {
  const unit = 10n ** BigInt(4 - currencyMinorUnits(currency));
  let sub = 0n;
  let tax = 0n;
  for (const l of result.lines) {
    const qty = parseUnits(l.quantity);
    const price = parseUnits(l.unit_price);
    const gross = roundToCurrency(divRound(qty * price, 10000n), currency) - parseUnits(l.discount);
    const taxable = parseUnits(l.taxable_value);
    const lineTax = parseUnits(l.tax_amount);
    if (inclusive) assert.equal(taxable + lineTax, gross, "inclusive gross");
    else assert.equal(taxable, gross, "exclusive gross");
    assert.equal(parseUnits(l.line_total), taxable + lineTax);
    const compSum = l.tax_components.reduce((a, c) => a + parseUnits(c.amount), 0n);
    const compRate = l.tax_components.reduce((a, c) => a + parseUnits(c.rate), 0n);
    assert.equal(compSum, lineTax, "components sum to tax");
    assert.equal(compRate, parseUnits(l.tax_rate), "component rates sum to rate");
    const expected = divRound(taxable * parseUnits(l.tax_rate), 1000000n);
    const diff = lineTax > expected ? lineTax - expected : expected - lineTax;
    assert.ok(diff <= BigInt(Math.max(l.tax_components.length, 1)) * unit, `tax within tolerance (${diff})`);
    for (const v of [l.taxable_value, l.tax_amount, l.line_total]) {
      assert.ok(isCurrencyExact(parseUnits(v), currency), `${v} exact in ${currency}`);
    }
    sub += taxable;
    tax += lineTax;
  }
  assert.equal(parseUnits(result.totals.subtotal), sub);
  assert.equal(parseUnits(result.totals.tax_total), tax);
  assert.equal(
    parseUnits(result.totals.grand_total),
    sub + tax + parseUnits(result.totals.rounding_adjustment)
  );
}

test("money: parse / format / rounding is exact and half away from zero", () => {
  assert.equal(formatUnits(parseUnits("0.1") + parseUnits("0.2")), "0.3");
  assert.equal(formatUnits(roundToCurrency(parseUnits("2.345"), "INR")), "2.35");
  assert.equal(formatUnits(roundToCurrency(parseUnits("-2.345"), "INR")), "-2.35");
  assert.equal(formatUnits(roundToCurrency(parseUnits("2.5"), "JPY")), "3");
  assert.equal(formatUnits(roundToCurrency(parseUnits("1.2345"), "KWD")), "1.235");
  assert.equal(formatUnits(parseUnits("12.5"), 2), "12.50");
  assert.throws(() => parseUnits("1.23456"), /Too many decimals/);
  assert.throws(() => parseUnits("1e3"), /Not a plain decimal/);
  assert.throws(() => parseUnits("0.125", 2), /Too many decimals/);
});

test("money: FX conversion rounds once into the base currency", () => {
  // 1 USD = 83.1234567891 INR; 19.99 USD -> 1661.64 INR (1661.6378...)
  const rate = parseRate10("83.1234567891");
  assert.equal(formatUnits(convert(parseUnits("19.99"), rate, 2)), "1661.64");
  // JPY base: 0 decimals
  assert.equal(formatUnits(convert(parseUnits("10"), parseRate10("151.5"), 0)), "1515");
  assert.throws(() => parseRate10("0"), /positive/);
  assert.throws(() => parseRate10("-1"), /Not a rate/);
});

test("India GST: intra-state CGST + SGST, exclusive prices", () => {
  const r = computeDocumentTax(IN_PROFILE, { currency: "INR", placeOfSupply: "27" }, [
    { quantity: "3", unitPrice: "333.33", taxCode: null },
    { quantity: "1", unitPrice: "99.99", discount: "9.99", taxCode: "GST5" },
  ]);
  assert.equal(r.supplyType, "intra_state");
  assert.deepEqual(
    r.lines[0].tax_components.map((c) => [c.code, c.rate, c.amount]),
    [
      ["CGST", "9", "90"],
      ["SGST", "9", "90"],
    ]
  );
  assert.equal(r.lines[0].taxable_value, "999.99");
  assert.equal(r.lines[1].taxable_value, "90");
  assert.equal(r.lines[1].tax_amount, "4.5");
  assert.equal(r.totals.grand_total, "1274.49");
  assertSqlInvariants(r, "INR", false);
});

test("India GST: inter-state IGST, export zero-rated, cash rounding", () => {
  const inter = computeDocumentTax(IN_PROFILE, { currency: "INR", placeOfSupply: "29", cashRounding: true }, [
    { quantity: "1", unitPrice: "100.4", taxCode: "GST12" },
  ]);
  assert.equal(inter.supplyType, "inter_state");
  assert.deepEqual(inter.lines[0].tax_components, [{ code: "IGST", rate: "12", amount: "12.05" }]);
  assert.equal(inter.totals.rounding_adjustment, "-0.45");
  assert.equal(inter.totals.grand_total, "112");
  assertSqlInvariants(inter, "INR", false);

  const exp = computeDocumentTax(IN_PROFILE, { currency: "USD", buyerCountry: "US" }, [
    { quantity: "2", unitPrice: "10" },
  ]);
  assert.equal(exp.supplyType, "export");
  assert.equal(exp.totals.tax_total, "0");
  assert.equal(exp.lines[0].tax_components.length, 0);
});

test("India GST: inclusive POS prices split tax exactly", () => {
  const profile = { ...IN_PROFILE, pricesIncludeTax: true };
  for (const price of ["99", "1", "0.01", "1180", "333.33", "4999.99"]) {
    const r = computeDocumentTax(profile, { currency: "INR" }, [{ quantity: "3", unitPrice: price }]);
    assertSqlInvariants(r, "INR", true);
  }
  const r = computeDocumentTax(profile, { currency: "INR" }, [{ quantity: "1", unitPrice: "118" }]);
  assert.equal(r.lines[0].taxable_value, "100");
  assert.equal(r.lines[0].tax_amount, "18");
});

test("UK / EU VAT: standard rate, B2B cross-border reverse charge", () => {
  const uk = computeDocumentTax(
    { regime: "UK_VAT", pricesIncludeTax: true, sellerCountry: "GB", config: { default_rate: "20" } },
    { currency: "GBP" },
    [{ quantity: "1", unitPrice: "12" }]
  );
  assert.equal(uk.lines[0].taxable_value, "10");
  assert.equal(uk.lines[0].tax_amount, "2");
  assertSqlInvariants(uk, "GBP", true);

  const eu = { regime: "EU_VAT", pricesIncludeTax: false, sellerCountry: "DE", config: { default_rate: "19" } };
  const b2c = computeDocumentTax(eu, { currency: "EUR", buyerCountry: "DE" }, [{ quantity: "2", unitPrice: "9.99" }]);
  assert.equal(b2c.totals.tax_total, "3.8");
  const rc = computeDocumentTax(eu, { currency: "EUR", buyerCountry: "FR", buyerTaxId: "FR12345678901" }, [
    { quantity: "2", unitPrice: "9.99" },
  ]);
  assert.equal(rc.reverseCharge, true);
  assert.equal(rc.supplyType, "cross_border");
  assert.equal(rc.totals.tax_total, "0");
  assertSqlInvariants(rc, "EUR", false);
});

test("UAE VAT and ZATCA QR TLV payload", () => {
  const r = computeDocumentTax(
    { regime: "AE_VAT", pricesIncludeTax: false, sellerCountry: "AE", config: { default_rate: "5" } },
    { currency: "AED" },
    [{ quantity: "1", unitPrice: "200" }]
  );
  assert.equal(r.totals.grand_total, "210");
  const qr = zatcaQrPayload({
    sellerName: "Acme",
    vatNumber: "300000000000003",
    timestamp: "2026-01-01T10:00:00Z",
    total: "210.00",
    vatTotal: "10.00",
  });
  const bytes = Buffer.from(qr, "base64");
  assert.equal(bytes[0], 1);
  assert.equal(bytes[1], 4);
  assert.equal(bytes.subarray(2, 6).toString("utf8"), "Acme");
  assert.equal(bytes[6], 2);
});

test("US sales tax by destination state + resolver hook; Canada HST / GST+PST", () => {
  const us = { regime: "US_SALES_TAX", pricesIncludeTax: false, sellerCountry: "US", config: { rates_by_region: { CA: "7.25", OR: "0" } } };
  const ca = computeDocumentTax(us, { currency: "USD", placeOfSupply: "CA" }, [{ quantity: "1", unitPrice: "19.99" }]);
  assert.deepEqual(ca.lines[0].tax_components, [{ code: "SALES_TAX", rate: "7.25", amount: "1.45" }]);
  const or = computeDocumentTax(us, { currency: "USD", placeOfSupply: "OR" }, [{ quantity: "1", unitPrice: "19.99" }]);
  assert.equal(or.totals.tax_total, "0");
  assert.throws(
    () => computeDocumentTax(us, { currency: "USD", placeOfSupply: "TX" }, [{ quantity: "1", unitPrice: "1" }]),
    (e) => e instanceof TaxEngineError && e.code === "rate_missing"
  );
  const hooked = computeDocumentTax(us, { currency: "USD", placeOfSupply: "TX" }, [{ quantity: "1", unitPrice: "100" }], () => [
    { code: "SALES_TAX", rate: "8.25" },
  ]);
  assert.equal(hooked.totals.tax_total, "8.25");

  const canada = {
    regime: "CA_SALES_TAX",
    pricesIncludeTax: false,
    sellerCountry: "CA",
    config: {
      components_by_region: {
        ON: [{ code: "HST", rate: "13" }],
        BC: [
          { code: "GST", rate: "5" },
          { code: "PST", rate: "7" },
        ],
      },
    },
  };
  const bc = computeDocumentTax(canada, { currency: "CAD", placeOfSupply: "BC" }, [{ quantity: "3", unitPrice: "3.33" }]);
  assert.equal(bc.lines[0].tax_rate, "12");
  assertSqlInvariants(bc, "CAD", false);
  assert.deepEqual(
    taxBreakdown(bc.lines).map((b) => b.code),
    ["GST", "PST"]
  );
});

test("Rest of World custom groups and zero-decimal currencies", () => {
  const custom = {
    regime: "CUSTOM",
    pricesIncludeTax: true,
    sellerCountry: "JP",
    config: { groups: { STD: [{ code: "CT", rate: "10" }], FOOD: [{ code: "CT", rate: "8" }] }, default_group: "STD" },
  };
  const r = computeDocumentTax(custom, { currency: "JPY" }, [
    { quantity: "1", unitPrice: "1100" },
    { quantity: "3", unitPrice: "333", taxGroup: "FOOD" },
  ]);
  assert.equal(r.lines[0].taxable_value, "1000");
  assert.equal(r.lines[1].taxable_value, "925");
  assert.equal(r.lines[1].tax_amount, "74");
  assertSqlInvariants(r, "JPY", true);
  const none = computeDocumentTax({ regime: "NONE", pricesIncludeTax: false, sellerCountry: "HK", config: {} }, { currency: "HKD" }, [
    { quantity: "1", unitPrice: "5" },
  ]);
  assert.equal(none.totals.grand_total, "5");
});

test("TaxEngine rejects bad input instead of guessing", () => {
  const bad = (lines, ctx = { currency: "INR" }) => () => computeDocumentTax(IN_PROFILE, ctx, lines);
  assert.throws(bad([]), TaxEngineError);
  assert.throws(bad([{ quantity: "0", unitPrice: "1" }]), TaxEngineError);
  assert.throws(bad([{ quantity: "1", unitPrice: "-1" }]), TaxEngineError);
  assert.throws(bad([{ quantity: "1", unitPrice: "10", discount: "11" }]), (e) => e.code === "discount_exceeds");
  assert.throws(bad([{ quantity: "1", unitPrice: "0.1+0.2" }]), TaxEngineError);
  assert.throws(bad([{ quantity: "1", unitPrice: "1", discount: "0.001" }]), TaxEngineError);
});

test("randomised: every regime satisfies the SQL invariants", () => {
  let seed = 7;
  const next = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const profiles = [
    [IN_PROFILE, "INR", { placeOfSupply: "27" }],
    [{ ...IN_PROFILE, pricesIncludeTax: true }, "INR", { placeOfSupply: "07" }],
    [{ regime: "EU_VAT", pricesIncludeTax: true, sellerCountry: "FR", config: { default_rate: "20" } }, "EUR", {}],
    [{ regime: "GCC_VAT", pricesIncludeTax: false, sellerCountry: "BH", config: { default_rate: "10" } }, "BHD", {}],
  ];
  for (let i = 0; i < 300; i += 1) {
    const [profile, currency, ctx] = profiles[i % profiles.length];
    const minor = currencyMinorUnits(currency);
    const priceUnits = BigInt(next(500000) + 1) * 10n ** BigInt(4 - minor);
    const lines = [{ quantity: String(next(9) + 1), unitPrice: formatUnits(priceUnits) }];
    const r = computeDocumentTax(profile, { currency, ...ctx }, lines);
    assertSqlInvariants(r, currency, profile.pricesIncludeTax);
  }
});

test("tax codes match whatever their capitals; an unknown code is charged the default and reported", () => {
  const lines = [
    { quantity: "1", unitPrice: "100", taxCode: "gst5" },
    { quantity: "1", unitPrice: "100", taxCode: " GST5 " },
    { quantity: "1", unitPrice: "100", taxCode: "GST99" },
    { quantity: "1", unitPrice: "100", taxCode: null },
  ];
  const ctx = { currency: "INR", placeOfSupply: "27" };
  const r = computeDocumentTax(IN_PROFILE, ctx, lines);
  assertSqlInvariants(r, "INR", false);
  assert.deepEqual(r.lines.map((l) => l.tax_rate), ["5", "5", "18", "18"]);
  assert.deepEqual(r.unknownTaxCodes, [{ index: 2, taxCode: "GST99" }]);
  // The exact spelling wins when old data holds two spellings.
  const both = { ...IN_PROFILE, config: { ...IN_PROFILE.config, rates: { GST5: "5", gst5: "6" } } };
  assert.equal(computeDocumentTax(both, ctx, [lines[0]]).lines[0].tax_rate, "6");
  // No code decides the rate here, so there is nothing to warn about.
  assert.deepEqual(computeDocumentTax(IN_PROFILE, { currency: "INR", buyerCountry: "US" }, lines).unknownTaxCodes, []);
  assert.deepEqual(computeDocumentTax(IN_PROFILE, { ...ctx, reverseCharge: true }, lines).unknownTaxCodes, []);
  assert.deepEqual(computeDocumentTax(IN_PROFILE, ctx, lines, () => []).unknownTaxCodes, []);
  const us = { regime: "US_SALES_TAX", pricesIncludeTax: false, sellerCountry: "US", config: { default_rate: "7" } };
  assert.deepEqual(computeDocumentTax(us, { currency: "USD", placeOfSupply: "NY" }, lines).unknownTaxCodes, []);
  // Without a default rate there is nothing to charge.
  const none = { ...IN_PROFILE, config: { home_region: "27", rates: { GST5: "5" } } };
  assert.throws(() => computeDocumentTax(none, ctx, [lines[2]]), (e) => e instanceof TaxEngineError && e.code === "rate_missing");
});

test("a stored supply type decides the split; knownTaxCode answers with the tenant's spelling", () => {
  const line = [{ quantity: "1", unitPrice: "100", taxCode: "GST5" }];
  // Place of supply says Maharashtra, but the order was sold as inter-state.
  const r = computeDocumentTax(IN_PROFILE, { currency: "INR", placeOfSupply: "27", supplyType: "inter_state" }, line);
  assert.deepEqual([r.supplyType, r.lines[0].tax_components], ["inter_state", [{ code: "IGST", rate: "5", amount: "5" }]]);
  assert.equal(computeDocumentTax(IN_PROFILE, { currency: "INR", placeOfSupply: "27", supplyType: null }, line).supplyType, "intra_state");
  assert.equal(knownTaxCode(IN_PROFILE, " gst5 "), "GST5");
  assert.equal(knownTaxCode(IN_PROFILE, "GST99"), null);
  assert.equal(knownTaxCode(IN_PROFILE, "toString"), null);
  assert.equal(knownTaxCode({ ...IN_PROFILE, regime: "US_SALES_TAX" }, "GST5"), null);
});
