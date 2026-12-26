import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { endOfDayIso, isoToZonedInput, zonedToIso } from "../../lib/crm/end-of-day.ts";
import { ewayBillIssues } from "../../lib/tax/eway-bill.ts";
import { EWAY_DOCUMENT_FIELDS, EWAY_FORM_FIELDS, ewayFormPayload, ewayFormValues, splitEwayIssues } from "../../lib/tax/eway-form.ts";

const TZ = "Asia/Kolkata";
const messages = JSON.parse(readFileSync(new URL("../../messages/en.json", import.meta.url), "utf8"));
const EMPTY = Object.fromEntries(EWAY_FORM_FIELDS.map((f) => [f, null]));
const SAVED = { ...EMPTY, transportMode: "road", distanceKm: 980, vehicleNumber: "MH12AB1234", ewayBillNo: "123456789012", ewayBillGeneratedAt: "2026-12-25T18:45:30.123456+00:00" };

test("wall-clock conversion follows the workspace time zone, also over midnight and daylight saving", () => {
  assert.equal(isoToZonedInput("2026-12-25T18:45:30.123456+00:00", TZ), "2026-12-26T00:15");
  assert.equal(zonedToIso("2026-12-26T00:15", TZ), "2026-12-25T18:45:00.000Z");
  assert.equal(zonedToIso("2026-07-01T12:00", "Europe/London"), "2026-07-01T11:00:00.000Z");
  assert.equal(zonedToIso("nonsense", TZ), null);
  assert.equal(isoToZonedInput(null, TZ), "");
  assert.equal(isoToZonedInput("nonsense", TZ), "");
  assert.equal(endOfDayIso("2026-04-01", TZ), "2026-04-01T18:29:59.000Z");
});

test("the form always sends every field; an emptied one is null", () => {
  const values = ewayFormValues(SAVED, TZ);
  assert.deepEqual(Object.keys(values).sort(), [...EWAY_FORM_FIELDS].sort());
  const untouched = ewayFormPayload("id", values, SAVED, TZ);
  assert.equal(Object.keys(untouched).length, 11);
  assert.equal(untouched.ewayBillGeneratedAt, SAVED.ewayBillGeneratedAt, "seconds survive an unrelated edit");
  const blank = ewayFormPayload("id", Object.fromEntries(EWAY_FORM_FIELDS.map((f) => [f, " "])), SAVED, TZ);
  for (const f of ["distanceKm", "vehicleNumber", "transporterId", "transporterName", "transporterDocNo", "transporterDocDate", "ewayBillNo"]) assert.equal(blank[f], null, f);
});

test("a generated-at time belongs to its number", () => {
  const values = ewayFormValues(SAVED, TZ);
  const at = (patch) => ewayFormPayload("id", { ...values, ...patch }, SAVED, TZ).ewayBillGeneratedAt;
  assert.equal(at({ ewayBillNo: "1234 5678 9012" }), SAVED.ewayBillGeneratedAt, "same number typed with spaces");
  assert.equal(at({ ewayBillNo: "999999999999" }), null, "a new number starts a new time");
  assert.equal(at({ ewayBillNo: "" }), null);
  assert.equal(at({ ewayBillNo: "999999999999", ewayBillGeneratedAt: "2026-12-26T09:00" }), "2026-12-26T03:30:00.000Z");
});

test("every issue the download can report has a place and a translation", () => {
  const nothing = { line1: null, line2: null, city: null, stateCode: null, postalCode: null };
  const transport = { mode: null, distanceKm: null, vehicleNumber: null, vehicleType: null, transporterId: null, transporterName: null, docNo: null, docDate: null };
  const doc = (tr, extra = {}) => ({
    number: "INV-00000000000000001", date: "2026-12-26", type: "tax_invoice", seller: { name: null, gstin: null }, sellerStateCode: null, dispatch: nothing,
    buyer: { name: null, gstin: "bad" }, buyerStateCode: null, shipTo: nothing, transport: { ...transport, ...tr }, lines: [{ hsnSac: null }], ...extra,
  });
  const issues = [
    ...ewayBillIssues(doc({})),
    ...ewayBillIssues(doc({ mode: "road", distanceKm: 0, vehicleNumber: "?", transporterId: "?", docNo: "??", docDate: "2026-12-01" }, { lines: [] })),
    ...ewayBillIssues(doc({ mode: "road" })),
    ...ewayBillIssues(doc({ mode: "rail" })),
  ];
  const t = messages.eway;
  for (const issue of issues) {
    const { form, document } = splitEwayIssues([issue]);
    assert.equal(Object.keys(form).length + document.length, 1, issue.field);
    assert.ok(document.every((d) => d.field !== "other"), `${issue.field} has no label`);
    assert.ok(t.issue[issue.code], issue.code);
  }
  for (const f of EWAY_DOCUMENT_FIELDS) assert.ok(t.document[f], f);
  for (const f of EWAY_FORM_FIELDS) assert.ok(t.field[f] && t.fieldError[f], f);
  assert.deepEqual(splitEwayIssues([{ field: "lines.2.hsnSac", code: "invalid" }]).document, [{ field: "line_hsnSac", row: 3, code: "invalid" }]);
});

test("every reason the database can give for rejected tax lines is explained", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20260104000035_stage2_gst_eway_fy.sql", import.meta.url), "utf8");
  const start = sql.indexOf("CREATE FUNCTION app.marketplace_tax_lines");
  const lines = sql.slice(start, sql.indexOf("$$;", sql.indexOf("AS $$", start)));
  const codes = [...lines.matchAll(/DETAIL = '([a-z_]+)'/g), ...lines.matchAll(/json_decimal(?:_opt)?\([^)]*, '([a-z_]+)'\)/g)].map((m) => m[1]);
  assert.ok(codes.length > 15);
  for (const code of [...codes, "document_total", "stored_total"]) assert.ok(messages.taxLines.reason[code], code);
});
