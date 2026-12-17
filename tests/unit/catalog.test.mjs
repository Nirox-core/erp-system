import assert from "node:assert/strict";
import { test } from "node:test";

import { expandUpcE, isValidGtin } from "../../lib/catalog/barcode.ts";
import {
  cmToIn,
  fromKg,
  inToCm,
  kgToLb,
  lbToKg,
  normalizeDecimal,
  toCm,
  toKg,
  UnitConversionError,
} from "../../lib/catalog/units.ts";

test("exact lb/in definitions, rounded half-up to 4 dp", () => {
  assert.equal(lbToKg("1"), "0.4536");
  assert.equal(lbToKg("2.2046"), "1.0000");
  assert.equal(kgToLb("1"), "2.2046");
  assert.equal(kgToLb("0.4536"), "1.0000");
  assert.equal(inToCm("1"), "2.5400");
  assert.equal(inToCm("12.5"), "31.7500");
  assert.equal(cmToIn("2.54"), "1.0000");
  assert.equal(cmToIn("10"), "3.9370");
  assert.equal(cmToIn("0.0001"), "0.0000");
});

test("no float drift on values that break IEEE-754", () => {
  // 0.1 + 0.2 style inputs stay exact in fixed point.
  assert.equal(normalizeDecimal("0.3"), "0.3000");
  assert.equal(inToCm("0.1"), "0.2540");
  assert.equal(lbToKg("999999999999.9999"), "453592370000.0000");
});

test("unit-aware helpers", () => {
  assert.equal(toKg("5", "kg"), "5.0000");
  assert.equal(toKg("5", "lb"), "2.2680");
  assert.equal(toCm("4", "in"), "10.1600");
  assert.equal(fromKg("2.268", "lb"), "5.0001");
});

test("rejects negatives, exponents, and over-precision", () => {
  for (const bad of ["-1", "1e3", "1.23456", "", "abc", "1,5", " ", "0x10"]) {
    assert.throws(() => lbToKg(bad), UnitConversionError, bad);
  }
});

test("GTIN check digits", () => {
  assert.equal(isValidGtin("4006381333931", "ean13"), true);
  assert.equal(isValidGtin("4006381333932", "ean13"), false);
  assert.equal(isValidGtin("96385074", "ean8"), true);
  assert.equal(isValidGtin("96385075", "ean8"), false);
  assert.equal(isValidGtin("036000291452", "upc_a"), true);
  assert.equal(isValidGtin("036000291453", "upc_a"), false);
  assert.equal(isValidGtin("12345", "ean13"), false);
  assert.equal(isValidGtin("anything-goes", "code128"), true);
});

test("UPC-E expansion", () => {
  assert.equal(expandUpcE("01234505"), "012000003455");
  assert.equal(isValidGtin("01234505", "upc_e"), true);
  assert.equal(isValidGtin("01234506", "upc_e"), false);
  assert.equal(expandUpcE("21234505"), null);
});
