import assert from "node:assert/strict";
import { test } from "node:test";

import {
  INDIA_STARTER,
  MAX_TAX_CODES,
  needsTaxSetup,
  readTaxRates,
  removedTaxCodes,
  taxCodeState,
  taxRateFieldErrors,
  taxRatesUpdateSchema,
} from "../../lib/tax/rates.ts";

const stamp = "2026-12-25T10:00:00.000Z";
const input = (over = {}) => ({ expectedUpdatedAt: stamp, defaultRate: "18", codes: [{ code: "GST5", rate: "5" }], ...over });
const errors = (over) => {
  const r = taxRatesUpdateSchema.safeParse(input(over));
  return r.success ? null : taxRateFieldErrors(r.error);
};

test("rates: trimmed and stored in one canonical form", () => {
  const v = taxRatesUpdateSchema.parse(input({ defaultRate: " 18.00 ", codes: [{ code: " GST2.5 ", rate: "2.50" }, { code: "Z", rate: "000" }] }));
  assert.equal(v.defaultRate, "18");
  assert.deepEqual(v.codes, [{ code: "GST2.5", rate: "2.5" }, { code: "Z", rate: "0" }]);
  assert.equal(taxRatesUpdateSchema.parse(input({ defaultRate: "100" })).defaultRate, "100");
});

test("rates: out of range, too precise or non-numeric values are refused on the right field", () => {
  for (const bad of ["-1", "100.01", "101", "5.125", "5%", "1e1", "abc", "5,5"]) {
    assert.deepEqual(Object.keys(errors({ defaultRate: bad }) ?? {}), ["defaultRate"], bad);
    assert.deepEqual(Object.keys(errors({ codes: [{ code: "A", rate: "1" }, { code: "B", rate: bad }] }) ?? {}), ["codes.1.rate"], bad);
  }
  assert.ok(errors({ defaultRate: "" })?.defaultRate.includes("rate_required"));
  assert.ok(errors({ defaultRate: 18 }));
});

test("codes: characters, duplicates ignoring capitals, and the row limit", () => {
  assert.ok(errors({ codes: [{ code: "", rate: "5" }] })?.["codes.0.code"].includes("code_required"));
  assert.ok(errors({ codes: [{ code: "GST<5>", rate: "5" }] })?.["codes.0.code"].includes("code_invalid"));
  // "_" is allowed, so this is an ordinary code: it must survive the object round trip as data.
  const proto = taxRatesUpdateSchema.parse(input({ codes: [{ code: "__proto__", rate: "5" }] })).codes;
  const stored = JSON.parse(JSON.stringify({ rates: Object.fromEntries(proto.map((c) => [c.code, c.rate])) }));
  assert.deepEqual(readTaxRates(stored).codes, [{ code: "__proto__", rate: "5" }]);
  assert.deepEqual(errors({ codes: [{ code: "GST5", rate: "5" }, { code: "gst5 ", rate: "5" }] }), { "codes.1.code": ["code_duplicate"] });
  const many = (n) => Array.from({ length: n }, (_, i) => ({ code: `C${i}`, rate: "1" }));
  assert.equal(errors({ codes: many(MAX_TAX_CODES) }), null);
  assert.deepEqual(errors({ codes: many(MAX_TAX_CODES + 1) }), { codes: ["too_many_codes"] });
});

test("the India starter is itself valid", () => {
  assert.equal(errors({ defaultRate: INDIA_STARTER.defaultRate, codes: INDIA_STARTER.codes }), null);
});

test("removed codes: a capitals-only rename removes nothing", () => {
  const before = [{ code: "gst5", rate: "5" }, { code: "OLD", rate: "12" }];
  assert.deepEqual(removedTaxCodes(before, [{ code: "GST5", rate: "5" }, { code: "OLD", rate: "12" }]), []);
  assert.deepEqual(removedTaxCodes(before, [{ code: "GST5", rate: "5" }]), ["OLD"]);
  assert.deepEqual(removedTaxCodes(before, []), ["gst5", "OLD"]);
});

test("stored config: unexpected shapes are tolerated", () => {
  assert.deepEqual(readTaxRates(null), { defaultRate: null, codes: [] });
  assert.deepEqual(readTaxRates({ default_rate: 18, rates: { A: 5, B: "0" } }), {
    defaultRate: "18",
    codes: [{ code: "A", rate: "5" }, { code: "B", rate: "0" }],
  });
  assert.deepEqual(readTaxRates({ rates: ["x"] }).codes, []);
});

test("setup notice: only when nothing can be charged", () => {
  assert.equal(needsTaxSetup("IN_GST", {}), true);
  assert.equal(needsTaxSetup("IN_GST", { rates: { GST5: "5" } }), true);
  assert.equal(needsTaxSetup("IN_GST", { default_rate: "0" }), false);
  assert.equal(needsTaxSetup("NONE", {}), false);
  assert.equal(needsTaxSetup("US_SALES_TAX", { rates_by_region: { NY: "8" } }), false);
  assert.equal(needsTaxSetup("US_SALES_TAX", { rates_by_region: {} }), true);
});

test("a product's code: known ignores capitals, unknown is kept as written, other regimes do not judge it", () => {
  const table = { usesCodes: true, defaultRate: "18", codes: [{ code: "GST5", rate: "5" }] };
  assert.deepEqual(taxCodeState(null, table), { kind: "none" });
  assert.deepEqual(taxCodeState(" gst5", table), { kind: "known", code: "GST5", rate: "5" });
  assert.deepEqual(taxCodeState("GST12", table), { kind: "unknown", code: "GST12" });
  assert.deepEqual(taxCodeState("GST12", { ...table, codes: [] }), { kind: "unknown", code: "GST12" });
  assert.deepEqual(taxCodeState("GST12", { ...table, usesCodes: false }), { kind: "plain", code: "GST12" });
  assert.deepEqual(taxCodeState("GST12", null), { kind: "plain", code: "GST12" });
});
