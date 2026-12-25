import assert from "node:assert/strict";
import { test } from "node:test";

import { BULK_TAX_CODE_MAX, productListFiltersSchema, productTaxCodeBulkSchema } from "../../lib/catalog/schemas.ts";

const id = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n) => ({ productId: id(n), expectedUpdatedAt: "2026-12-25T10:00:00.000Z" });

test("tax filter: only the known forms", () => {
  assert.equal(productListFiltersSchema.parse({}).tax, undefined);
  for (const tax of ["none", "unknown", "code:GST5", "code:GST 5.5_a-b"]) assert.equal(productListFiltersSchema.parse({ tax }).tax, tax);
  for (const tax of ["GST5", "code:", "code:a'b", "code:<b>", `code:${"x".repeat(41)}`]) {
    assert.equal(productListFiltersSchema.safeParse({ tax }).success, false, tax);
  }
});

test("bulk tax code: 1 to 100 different products, empty text means no code", () => {
  const ok = (v) => productTaxCodeBulkSchema.safeParse(v).success;
  const many = (n) => Array.from({ length: n }, (_, i) => row(i));
  assert.equal(productTaxCodeBulkSchema.parse({ taxCode: "", products: [row(1)] }).taxCode, null);
  assert.equal(ok({ taxCode: null, products: many(BULK_TAX_CODE_MAX) }), true);
  assert.equal(ok({ taxCode: null, products: many(BULK_TAX_CODE_MAX + 1) }), false);
  assert.equal(ok({ taxCode: null, products: [] }), false);
  assert.equal(ok({ taxCode: null, products: [row(1), { ...row(1), productId: id(1).toUpperCase() }] }), false);
  assert.equal(ok({ taxCode: null, products: [{ productId: id(1) }] }), false, "a version is required");
  assert.equal(ok({ taxCode: "A<B", products: [row(1)] }), false);
});
