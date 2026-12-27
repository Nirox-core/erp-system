import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { resolveActor } from "../../lib/audit/actor.ts";
import { fieldChanges, formatAuditValue, humanizeKey } from "../../lib/audit/changes.ts";
import { stripRestrictedFields } from "../../lib/audit/redact.ts";
import { LEDGER_MOVEMENT_TYPES, ledgerFiltersSchema, productMovementsSchema } from "../../lib/catalog/schemas.ts";
import { formatSignedNumber } from "../../lib/format.ts";
import { publicMessages } from "../../lib/i18n/public-messages.ts";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const messages = JSON.parse(read("messages/en.json"));
const UUID = "b0000000-0000-4000-8000-000000000001";
const format = { locale: "en", timeZone: "Asia/Kolkata", words: { yes: "Yes", no: "No", hidden: "Hidden", empty: "—" } };
const text = (value, key = "name") => formatAuditValue(value, key, format);

describe("old -> new", () => {
  it("lists only what changed, and does not call an unrecorded old value empty", () => {
    assert.deepEqual(
      fieldChanges({ name: "A", mrp: {}, brand: "X", same: 1, blank: {} }, { name: "B", mrp: "10.0000", brand: {}, same: 1, blank: null, tax_id: "T" }),
      [
        { key: "name", before: "A", after: "B" },
        { key: "mrp", before: null, after: "10.0000" },
        { key: "brand", before: "X", after: null },
        { key: "tax_id", after: "T" },
      ]
    );
    assert.deepEqual(fieldChanges({ status: "draft" }, {}), [{ key: "status", before: "draft" }]);
    assert.deepEqual(fieldChanges({}, {}), []);
    assert.deepEqual(fieldChanges({ on: true }, { on: false }), [{ key: "on", before: true, after: false }]);
    assert.deepEqual(fieldChanges({ qty: 0 }, { qty: 5 }), [{ key: "qty", before: 0, after: 5 }]);
  });

  it("formats values without changing identifiers", () => {
    assert.equal(text("100.0000"), "100");
    assert.equal(text("99.5000"), "99.5");
    assert.equal(text("0.0000"), "0");
    assert.equal(text("-2.2500"), "-2.25");
    for (const kept of ["007", "1.10", "100", "4006381333931", "A_b"]) assert.equal(text(kept, "sku"), kept);
    assert.equal(text(true), "Yes");
    assert.equal(text(false), "No");
    assert.equal(text(null), "—");
    assert.equal(text({}), "—");
    assert.equal(text("[redacted]"), "Hidden");
    assert.equal(text(UUID), "#b0000000");
    assert.equal(text("pending_margin_approval", "status"), "pending margin approval");
    assert.equal(text("my_brand", "brand"), "my_brand");
    assert.equal(text("2026-12-31", "expires_on"), "Dec 31, 2026");
    assert.match(text("2026-12-31T20:00:00.000Z", "expires_at"), /^Jan 1, 2027, 1:30/);
    assert.equal(text([{ product_id: UUID, quantity: "2.0000" }, { product_id: UUID, quantity: "1.0000" }]), "Product id: #b0000000, Quantity: 2; Product id: #b0000000, Quantity: 1");
    assert.equal(text("x".repeat(500)).length, 160);
    assert.equal(humanizeKey("expected_close_date"), "Expected close date");
    assert.equal(humanizeKey("invoiceNumber"), "Invoice number");
  });

  it("signs quantities", () => {
    assert.deepEqual(["5.0000", "-2.0000", "0.0000", "1200"].map((v) => formatSignedNumber(v)), ["+5", "-2", "0", "+1,200"]);
  });
});

describe("who did it", () => {
  const base = { userId: UUID, name: null, email: null, actorType: "user", action: "stock.adjusted" };
  const nobody = { name: null, email: null };
  it("System, Former member and platform staff", () => {
    assert.deepEqual(resolveActor({ ...base, userId: null, actorType: "system" }), { kind: "system", ...nobody });
    assert.deepEqual(resolveActor({ ...base, userId: null, actorType: "public_link" }), { kind: "system", ...nobody });
    assert.deepEqual(resolveActor(base), { kind: "former", ...nobody });
    assert.deepEqual(resolveActor({ ...base, name: "  " }), { kind: "former", ...nobody });
    assert.deepEqual(resolveActor({ ...base, action: "admin.plan_changed" }), { kind: "support", ...nobody });
    assert.deepEqual(resolveActor({ ...base, name: "Staff", email: "s@x.test", actorType: "impersonated_admin" }), { kind: "support", ...nobody });
  });
  it("name first; the address only when the query returned it, and never twice", () => {
    assert.deepEqual(resolveActor({ ...base, name: "Asha", email: "a@x.test" }), { kind: "member", name: "Asha", email: "a@x.test" });
    assert.deepEqual(resolveActor({ ...base, name: "Asha" }), { kind: "member", name: "Asha", email: null });
    assert.deepEqual(resolveActor({ ...base, email: "a@x.test" }), { kind: "member", name: "a@x.test", email: null });
  });
  it("has copy for every kind, field and movement type", () => {
    assert.deepEqual(messages.history.actor, { system: "System", former: "Former member", support: "Platform support" });
    const labelled = [.../const LABELLED = \[([^\]]*)\]/.exec(read("components/audit/field-changes.tsx"))[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(labelled.sort(), Object.keys(messages.history.field).sort());
    assert.deepEqual(Object.keys(messages.catalog.movement).sort(), [...LEDGER_MOVEMENT_TYPES].sort());
  });
  it("keeps cost and margin labels out of the public pages (the same words phase66 looks for on a buyer quote)", () => {
    assert.doesNotMatch(JSON.stringify(publicMessages(messages)), /cost_price|costPrice|margin_pct|marginPct|net margin|\bcost price\b/i);
  });
});

describe("restricted fields never reach a diff", () => {
  const before = { cost_price: "41.3700", margin_pct: "10", unitCost: "4", lines: [{ component_cost: "7", landed_cost_total: "8", qty: 1 }], freight_amount: "9", grand_total: "118.0000", tax_total: "18", selling_price: "99", margin_status: "ok" };
  const after = { ...before, cost_price: "62.1900", margin_pct: "12", unitCost: "5", freight_amount: "10", grand_total: "105.0000", tax_total: "5", selling_price: "89", margin_status: "below" };
  const keys = (cost, money) => fieldChanges(stripRestrictedFields(before, cost, money), stripRestrictedFields(after, cost, money)).map((c) => c.key);

  it("cost and margin for readers without catalog.view_cost, order money for warehouse staff", () => {
    assert.deepEqual(keys(true, true), ["selling_price", "margin_status"]);
    assert.deepEqual(keys(true, false), ["grand_total", "tax_total", "selling_price", "margin_status"]);
    assert.deepEqual(keys(false, false), ["cost_price", "margin_pct", "unitCost", "freight_amount", "grand_total", "tax_total", "selling_price", "margin_status"]);
    assert.deepEqual(stripRestrictedFields(before, true, true).lines, [{ qty: 1 }]);
  });
});

describe("ledger filters", () => {
  it("movementType is one of the ledger's types", () => {
    assert.equal(ledgerFiltersSchema.parse({}).movementType, undefined);
    for (const type of LEDGER_MOVEMENT_TYPES) assert.equal(ledgerFiltersSchema.parse({ movementType: type }).movementType, type);
    for (const bad of ["", "ADJUSTMENT", "adjustment' or 1=1", 5, ["sale"]]) assert.equal(ledgerFiltersSchema.safeParse({ movementType: bad }).success, false, String(bad));
  });
  it("matches the check constraint of the database", () => {
    // The newest migration that sets the constraint wins.
    const sql = readdirSync(new URL("../../supabase/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort().map((f) => read(`supabase/migrations/${f}`)).join("\n");
    const allowed = [...sql.matchAll(/stock_ledger_movement_type_check CHECK \(movement_type IN \(([^)]*)\)/g)].at(-1)[1];
    assert.deepEqual([...allowed.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort(), [...LEDGER_MOVEMENT_TYPES].sort());
  });
  it("the drawer's request needs a product and defaults to adjustments", () => {
    assert.deepEqual(productMovementsSchema.parse({ productId: UUID }), { productId: UUID, allMovements: false });
    assert.equal(productMovementsSchema.safeParse({}).success, false);
    assert.equal(productMovementsSchema.safeParse({ productId: UUID, beforeSeq: "1;drop" }).success, false);
  });
});
