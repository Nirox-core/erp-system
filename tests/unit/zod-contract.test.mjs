/** Input behaviour that Zod 4 changes by default and that forms, saved rows and the database rely on. */
import assert from "node:assert/strict";
import test from "node:test";

import { supplierSaveSchema, purchaseOrderFiltersSchema } from "../../lib/procurement/schemas.ts";
import { warehouseCreateSchema } from "../../lib/catalog/schemas.ts";
import { preferencesSchema } from "../../lib/notifications/schemas.ts";
import { impersonationStartSchema } from "../../lib/platform/schemas.ts";

const prefs = { chimeEnabled: true, toastEnabled: true, phoneE164: null };

test("ids accept every UUID PostgreSQL accepts, and nothing else", () => {
  const parse = (tenantId) => impersonationStartSchema.safeParse({ tenantId, reason: "support ticket" }).success;
  assert.equal(parse("11111111-1111-1111-1111-111111111111"), true);
  assert.equal(parse("11111111-1111-1111-1111-11111111111"), false);
  assert.equal(parse("' or 1=1 --"), false);
});

test("an omitted nested object still runs its field defaults", () => {
  const supplier = supplierSaveSchema.parse({ name: "Acme", currency: "INR" });
  assert.deepEqual(supplier.contact, { name: null, email: null, phone: null, address: null });
  const warehouse = warehouseCreateSchema.parse({ code: "WH-01", name: "Main" });
  assert.deepEqual(warehouse.address, { line1: null, city: null, region: null, postalCode: null, countryCode: null });
});

test("muted channels may name only some events, never unknown ones", () => {
  assert.equal(preferencesSchema.safeParse({ ...prefs, mutedChannels: { "order.created": ["email"] } }).success, true);
  assert.equal(preferencesSchema.safeParse({ ...prefs, mutedChannels: { nope: ["email"] } }).success, false);
});

test("strict schemas refuse unknown keys such as tenant_id", () => {
  const res = preferencesSchema.safeParse({ ...prefs, tenant_id: "x" });
  assert.equal(res.success, false);
  assert.equal(res.error.issues[0].code, "unrecognized_keys");
});

test("list filters fall back instead of failing", () => {
  const { page, pageSize, status } = purchaseOrderFiltersSchema.parse({ page: "-4", status: "nope" });
  assert.deepEqual({ page, pageSize, status }, { page: 1, pageSize: 25, status: undefined });
});
