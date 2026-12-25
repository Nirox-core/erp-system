import assert from "node:assert/strict";
import { test } from "node:test";

import { needsAttention, stockStatus } from "../../lib/marketplace/stock-status.ts";
import { parseStoreRef } from "../../lib/marketplace/store-ref.ts";
import { httpsUrlSchema, manualStoreCreateSchema, storeListingBulkSchema, storeListingSaveSchema } from "../../lib/marketplace/store-schemas.ts";

const ID = "b0000000-0000-4000-8000-000000000001";
const hand = (available, shown, lowStock = false) => stockStatus({ available, shown, expected: null, live: false, lowStock });
const live = (available, shown, expected, lowStock = false) => stockStatus({ available, shown, expected, live: true, lowStock });

test("stock status: hand-listed store", () => {
  assert.equal(hand(6, null), "not_checked");
  assert.equal(hand(0, 3), "out_of_stock");
  assert.equal(hand(-2, 1), "out_of_stock");
  assert.equal(hand(6, 10), "too_many");
  assert.equal(hand(6, 6, true), "low_stock");
  assert.equal(hand(6, 4, true), "low_stock");
  assert.equal(hand(6, 4), "fewer");
  assert.equal(hand(6, 6), "ok");
  assert.equal(hand(0, 0), "ok");
  assert.equal(hand(null, 25), "ok", "a SKU that is not counted has nothing to compare");
});

test("stock status: live channel compares with what should be sent", () => {
  assert.equal(live(10, null, 8), "not_checked");
  assert.equal(live(0, 5, 0), "out_of_stock");
  assert.equal(live(6, 10, 4), "too_many");
  assert.equal(live(10, 5, 8), "mismatch");
  assert.equal(live(10, 8, 8), "ok", "the buffer explains the difference");
  assert.equal(live(10, 8, 8, true), "low_stock");
});

test("only real problems need attention", () => {
  const flagged = ["not_checked", "out_of_stock", "too_many", "mismatch", "low_stock", "fewer", "ok", null].filter(needsAttention);
  assert.deepEqual(flagged, ["out_of_stock", "too_many", "mismatch", "low_stock"]);
});

test("links are https only; blank means none", () => {
  assert.equal(httpsUrlSchema.parse("  "), null);
  assert.equal(httpsUrlSchema.parse(" https://shop.example/a?b=1 "), "https://shop.example/a?b=1");
  for (const bad of ["http://shop.example", "javascript:alert(1)", "//shop.example", "https://", "https://a b", 'https://x"onclick=', `https://x.example/${"a".repeat(500)}`])
    assert.equal(httpsUrlSchema.safeParse(bad).success, false, bad);
});

test("store input is bounded and carries no tenant or author", () => {
  assert.equal(manualStoreCreateSchema.safeParse({ name: "  ", url: null }).success, false);
  assert.deepEqual(manualStoreCreateSchema.parse({ name: " My site ", url: "", tenantId: ID }), { name: "My site", url: null });
  const base = { productId: ID, store: `manual:${ID}`, listed: true, itemUrl: null, websiteQty: 10, expectedUpdatedAt: null };
  assert.equal(storeListingSaveSchema.safeParse(base).success, true);
  for (const bad of [{ websiteQty: -1 }, { websiteQty: 1.5 }, { websiteQty: 1_000_001 }, { store: ID }, { store: `other:${ID}` }, { store: `MANUAL:${ID}` }, { listed: false }])
    assert.equal(storeListingSaveSchema.safeParse({ ...base, ...bad }).success, false, JSON.stringify(bad));
  assert.equal(storeListingBulkSchema.parse({ store: `channel:${ID}`, listed: true, productIds: [ID] }).includeVariants, false);
  assert.equal(storeListingBulkSchema.safeParse({ store: `manual:${ID}`, listed: true, productIds: [] }).success, false);
  assert.deepEqual(parseStoreRef(`channel:${ID}`), { kind: "channel", id: ID });
});
