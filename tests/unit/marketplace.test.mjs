import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { checkListingCompliance } from "../../adapters/marketplace/compliance.ts";
import { LiveMarketplaceAdapter } from "../../adapters/marketplace/live/adapter.ts";
import {
  AMAZON_MARKETPLACE_IDS,
  buildJsonListingsFeed,
  buildPatchInventory,
  buildPutListingsItem,
} from "../../adapters/marketplace/live/amazon.ts";
import { buildFlipkartInventory, buildFlipkartListing } from "../../adapters/marketplace/live/flipkart.ts";
import { DISABLED_TRANSPORT } from "../../adapters/marketplace/live/transport.ts";
import { CONNECTORS, connectorFor, connectorsForPack } from "../../adapters/marketplace/registry.ts";
import { SandboxMarketplaceAdapter } from "../../adapters/marketplace/sandbox.ts";
import {
  channelCredentialContext,
  CredentialCryptoError,
  maskSecret,
  openCredentials,
  parseKeyRing,
  sealCredentials,
} from "../../lib/crypto/aead.ts";
import { compareDecimal, fromScaled, toScaled } from "../../lib/marketplace/decimal.ts";
import { computePushQuantity } from "../../lib/marketplace/stock-math.ts";
import { sanitizeAdapterMessage } from "../../lib/sync/sanitize.ts";

const KEY = randomBytes(32).toString("base64");
const CTX = channelCredentialContext("t-1", "c-1", "amazon");

function listing(overrides = {}) {
  return {
    externalSku: "SKU-1",
    externalListingId: null,
    title: "Cotton T-Shirt",
    sellingPrice: "399.0000",
    mrp: "499.0000",
    currency: "INR",
    attributes: {},
    product: {
      sku: "SKU-1",
      name: "Cotton T-Shirt",
      description: null,
      brand: "Acme",
      category: "Apparel",
      barcode: "8901234567890",
      barcodeType: "ean13",
      hsnSac: "6109",
      taxCode: null,
      uom: "ea",
      mrp: "499.0000",
      sellingPrice: "399.0000",
      weightKg: "0.2000",
      lengthCm: null,
      widthCm: null,
      heightCm: null,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Credential encryption
// ---------------------------------------------------------------------------
test("credentials round-trip with AES-256-GCM and never store plaintext", () => {
  const ring = parseKeyRing({ key: KEY });
  const values = { sellerId: "A1B2C3", refreshToken: "Atzr|super-secret-refresh-token" };
  const { blob, keyVersion } = sealCredentials(values, ring, CTX);
  assert.equal(keyVersion, 1);
  assert.equal(blob.includes(Buffer.from("super-secret")), false);
  assert.deepEqual(openCredentials(blob, 1, ring, CTX), values);
  // Fresh IV each time.
  assert.notDeepEqual(sealCredentials(values, ring, CTX).blob, blob);
});

test("credentials bound to tenant / connection / channel (AAD) and tamper-evident", () => {
  const ring = parseKeyRing({ key: KEY });
  const { blob } = sealCredentials({ apiKey: "abcdefgh12345678" }, ring, CTX);
  assert.throws(() => openCredentials(blob, 1, ring, channelCredentialContext("t-2", "c-1", "amazon")), {
    code: "decrypt_failed",
  });
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => openCredentials(tampered, 1, ring, CTX), { code: "decrypt_failed" });
  assert.throws(() => openCredentials(blob, 2, ring, CTX), { code: "payload_invalid" });
});

test("key ring: rotation keeps old rows readable; missing / short keys fail closed", () => {
  const oldRing = parseKeyRing({ key: KEY });
  const { blob } = sealCredentials({ apiKey: "abcdefgh12345678" }, oldRing, CTX);
  const newKey = randomBytes(32).toString("hex");
  const rotated = parseKeyRing({ key: newKey, version: "2", previous: `1:${KEY}` });
  assert.equal(openCredentials(blob, 1, rotated, CTX).apiKey, "abcdefgh12345678");
  assert.equal(sealCredentials({ a: "b" }, rotated, CTX).keyVersion, 2);
  assert.throws(() => openCredentials(blob, 1, parseKeyRing({ key: newKey, version: "2" }), CTX), {
    code: "unknown_key_version",
  });
  assert.throws(() => parseKeyRing({}), (err) => err instanceof CredentialCryptoError && err.code === "key_missing");
  assert.throws(() => parseKeyRing({ key: randomBytes(16).toString("base64") }), { code: "key_invalid" });
  assert.throws(() => parseKeyRing({ key: KEY, version: "0" }), { code: "key_invalid" });
});

test("masked preview shows at most the last 4 characters", () => {
  assert.equal(maskSecret("Atzr|abcdefghWXYZ"), "••••WXYZ");
  assert.equal(maskSecret("short"), "••••");
});

// ---------------------------------------------------------------------------
// Decimal + buffer stock math
// ---------------------------------------------------------------------------
test("decimal helpers are exact", () => {
  assert.equal(toScaled("0.1") + toScaled("0.2"), toScaled("0.3"));
  assert.equal(fromScaled(toScaled("12.5000")), "12.5");
  assert.equal(compareDecimal("399.9999", "400"), -1);
});

test("push quantity: floor, buffer, cap, never negative", () => {
  assert.equal(computePushQuantity({ kind: "simple", available: "15.0000" }, 2, null), 13);
  assert.equal(computePushQuantity({ kind: "simple", available: "9.9999" }, 0, null), 9);
  assert.equal(computePushQuantity({ kind: "simple", available: "3" }, 5, null), 0);
  assert.equal(computePushQuantity({ kind: "simple", available: "500" }, 10, 100), 100);
  assert.equal(computePushQuantity({ kind: "simple", available: "0" }, 0, null), 0);
  assert.throws(() => computePushQuantity({ kind: "simple", available: "1" }, -1, null), RangeError);
  assert.throws(() => computePushQuantity({ kind: "simple", available: "1" }, 1.5, null), RangeError);
});

test("push quantity: bundles use the scarcest tracked component; untracked needs a cap", () => {
  const bundle = {
    kind: "bundle",
    components: [
      { perBundle: "2", available: "11", tracked: true },
      { perBundle: "1", available: "4", tracked: true },
      { perBundle: "1", available: "0", tracked: false },
    ],
  };
  assert.equal(computePushQuantity(bundle, 0, null), 4);
  assert.equal(computePushQuantity(bundle, 1, null), 3);
  assert.equal(computePushQuantity({ kind: "bundle", components: [] }, 0, null), null);
  assert.equal(computePushQuantity({ kind: "untracked" }, 0, null), null);
  assert.equal(computePushQuantity({ kind: "untracked" }, 0, 25), 25);
});

// ---------------------------------------------------------------------------
// Registry + compliance + sandbox
// ---------------------------------------------------------------------------
test("region packs and connector ids", () => {
  assert.deepEqual(
    connectorsForPack("IN").map((c) => c.id).sort(),
    ["amazon_in", "flipkart", "meesho", "shopify", "woocommerce"].sort()
  );
  assert.deepEqual(
    connectorsForPack("GLOBAL").map((c) => c.id).sort(),
    ["amazon_ae", "amazon_eu", "amazon_na", "amazon_uk", "ebay", "noon", "shopify", "walmart", "woocommerce"].sort()
  );
  assert.equal(connectorFor("amazon", "US"), "amazon_na");
  assert.equal(connectorFor("amazon", "GLOBAL"), null);
  assert.equal(connectorFor("flipkart", "US"), null);
  assert.equal(connectorFor("pos", "IN"), null);
  for (const def of Object.values(CONNECTORS)) {
    assert.ok(def.regions.length > 0, def.id);
  }
});

test("compliance: Flipkart reports missing HSN / FSN / SLA / shipping fees", () => {
  const issues = checkListingCompliance("flipkart", listing({ product: { ...listing().product, hsnSac: null } }));
  const codes = issues.map((i) => i.code);
  assert.ok(codes.includes("missing_hsn"));
  assert.equal(issues.find((i) => i.code === "missing_hsn").message, "Missing HSN Code");
  assert.ok(codes.includes("missing_fsn"));
  assert.ok(codes.includes("missing_procurement_sla_days"));
  assert.ok(codes.includes("missing_shipping_fee_local"));
});

test("compliance: India MRP rule and price above MRP", () => {
  const codes = checkListingCompliance("amazon_in", listing({ sellingPrice: "600", attributes: { productType: "SHIRT" } })).map((i) => i.code);
  assert.deepEqual(codes, ["price_above_mrp"]);
});

test("sandbox: actionable errors, brand approval, deterministic live ids, inventory echo", async () => {
  const amazon = new SandboxMarketplaceAdapter("amazon_in", "IN", "conn-1");
  const gated = await amazon.createListing(listing({ attributes: { productType: "SHIRT", brand: "Nike" } }));
  assert.equal(gated.ok, false);
  assert.equal(gated.error.code, "validation_failed");
  assert.equal(gated.error.retryable, false);
  assert.ok(gated.error.issues.some((i) => i.message === "Brand Approval Required"));

  const ok = await amazon.createListing(listing({ attributes: { productType: "SHIRT" } }));
  assert.equal(ok.ok, true);
  assert.match(ok.data.externalListingId, /^SBX-AMZ-[0-9A-F]{12}$/);
  const again = await amazon.createListing(listing({ attributes: { productType: "SHIRT" } }));
  assert.equal(again.data.externalListingId, ok.data.externalListingId);

  const throttled = await amazon.pushInventory({ externalSku: "X-SBX-RATE-LIMIT", externalListingId: null, quantity: 3 });
  assert.equal(throttled.ok, false);
  assert.equal(throttled.error.retryable, true);
  const echo = await amazon.pushInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 7 });
  assert.deepEqual(echo, { ok: true, data: { acknowledgedQuantity: 7 }, httpStatus: 200 });
});

// ---------------------------------------------------------------------------
// Live contracts (builders only) + fail-closed live adapter
// ---------------------------------------------------------------------------
test("Amazon SP-API: Listings Items PUT + PATCH inventory + JSON_LISTINGS_FEED", () => {
  const put = buildPutListingsItem("amazon_in", "A1SELLER", listing({ externalSku: "SKU 1/2", attributes: { productType: "SHIRT" } }));
  assert.equal(put.method, "PUT");
  assert.equal(
    put.url,
    `https://sellingpartnerapi-eu.amazon.com/listings/2021-08-01/items/A1SELLER/SKU%201%2F2?marketplaceIds=${AMAZON_MARKETPLACE_IDS.amazon_in}&issueLocale=en_US`
  );
  assert.equal(put.body.productType, "SHIRT");
  assert.equal(put.body.requirements, "LISTING");
  assert.equal(put.body.attributes.purchasable_offer[0].our_price[0].schedule[0].value_with_tax, 399);
  assert.equal(JSON.stringify(put).includes("cost"), false);

  const patch = buildPatchInventory("amazon_na", "A1SELLER", "SKU-1", "SHIRT", 5, AMAZON_MARKETPLACE_IDS.amazon_na);
  assert.match(patch.url, /^https:\/\/sellingpartnerapi-na\.amazon\.com\//);
  assert.deepEqual(patch.body.patches[0].value, [{ fulfillment_channel_code: "DEFAULT", quantity: 5 }]);

  const feed = buildJsonListingsFeed("A1SELLER", [
    { sku: "A", operationType: "PATCH", productType: "SHIRT", quantity: 2 },
    { sku: "B", operationType: "DELETE" },
  ]);
  assert.deepEqual(feed.header, { sellerId: "A1SELLER", version: "2.0", issueLocale: "en_US" });
  assert.equal(feed.messages[0].messageId, 1);
  assert.equal(feed.messages[0].patches[0].path, "/attributes/fulfillment_availability");
  assert.deepEqual(feed.messages[1], { messageId: 2, sku: "B", operationType: "DELETE" });
  assert.throws(() => buildJsonListingsFeed("A1SELLER", []), RangeError);
});

test("Flipkart v3: listing + inventory payload shape", () => {
  const body = buildFlipkartListing(
    listing({ attributes: { fsn: "TSHFSN123", procurementSlaDays: 2, shippingFeeLocal: "0", shippingFeeZonal: "30", shippingFeeNational: "50" } }),
    { locationId: "LOC1" },
    "ACTIVE",
    0
  )["SKU-1"];
  assert.equal(body.product_id, "TSHFSN123");
  assert.deepEqual(body.price, { mrp: 499, selling_price: 399, currency: "INR" });
  assert.equal(body.tax.hsn, "6109");
  assert.equal(body.listing_status, "ACTIVE");
  assert.equal(body.shipping_fees.national, 50);
  assert.equal(body.fulfillment.dispatch_sla, 2);
  const inv = buildFlipkartInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 4, attributes: { fsn: "TSHFSN123" } }, { locationId: "LOC1" });
  assert.equal(inv.url, "https://api.flipkart.net/sellers/listings/v3/update/inventory");
  assert.deepEqual(inv.body["SKU-1"].locations, [{ id: "LOC1", inventory: 4 }]);
});

test("live adapter fails closed: disabled transport, missing keys, never simulates", async () => {
  const auth = { sellerId: "A1SELLER", lwaClientId: "client-id-1234", lwaClientSecret: "client-secret-1234", refreshToken: "Atzr|token-1234" };
  const live = new LiveMarketplaceAdapter("amazon_in", "IN", auth, DISABLED_TRANSPORT);
  const res = await live.createListing(listing({ attributes: { productType: "SHIRT" } }));
  assert.deepEqual(res, {
    ok: false,
    error: { code: "live_not_enabled", message: "Live marketplace calls are not enabled yet", retryable: false },
  });
  const missing = new LiveMarketplaceAdapter("amazon_in", "IN", { sellerId: "A1SELLER" }, DISABLED_TRANSPORT);
  assert.equal((await missing.pushInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 1 })).error.code, "credentials_missing");
  // The transport receives credentials separately; failures never echo them.
  let seen;
  const spy = {
    async send(request) {
      seen = request;
      return { status: 401, body: { message: "bad token Atzr|token-1234" } };
    },
  };
  const denied = await new LiveMarketplaceAdapter("amazon_in", "IN", auth, spy).pushInventory({
    externalSku: "SKU-1",
    externalListingId: null,
    quantity: 1,
    attributes: { productType: "SHIRT" },
  });
  assert.equal(denied.error.code, "credentials_invalid");
  assert.equal(JSON.stringify(denied).includes("Atzr"), false);
  assert.equal(JSON.stringify(seen).includes("Atzr"), false);
});

test("adapter messages are scrubbed of tokens, secrets, and emails", () => {
  const out = sanitizeAdapterMessage(
    "401 Bearer eyJhbGciOi.abc for buyer jane@example.com client_secret=s3cr3t token: abc123 " + "x".repeat(40)
  );
  assert.equal(out.includes("eyJhbGciOi"), false);
  assert.equal(out.includes("jane@example.com"), false);
  assert.equal(out.includes("s3cr3t"), false);
  assert.equal(out.includes("abc123"), false);
  assert.ok(out.length <= 300);
});

// ---------------------------------------------------------------------------
// Part 3 additions: fail-closed crypto, BigInt bounds, no legacy XML, error redaction
// ---------------------------------------------------------------------------
test("crypto fails closed: blank / malformed keys, truncated or foreign blobs, and no plaintext in errors", () => {
  assert.throws(() => parseKeyRing({ key: "   " }), { code: "key_missing" });
  assert.throws(() => parseKeyRing({ key: KEY, previous: "nocolon" }), { code: "key_invalid" });
  assert.throws(() => parseKeyRing({ key: KEY, version: "1", previous: `1:${KEY}` }), { code: "key_invalid" });
  const ring = parseKeyRing({ key: KEY });
  const { blob } = sealCredentials({ apiKey: "very-secret-value-1234" }, ring, CTX);
  assert.throws(() => openCredentials(blob.subarray(0, 20), 1, ring, CTX), { code: "payload_invalid" });
  const wrongFormat = Buffer.from(blob);
  wrongFormat[0] = 9;
  assert.throws(() => openCredentials(wrongFormat, 1, ring, CTX), { code: "payload_invalid" });
  // A flipped bit in the tag, IV, or header AAD must each be rejected.
  for (const offset of [3, 15, 2]) {
    const bad = Buffer.from(blob);
    bad[offset] ^= 0x01;
    assert.throws(() => openCredentials(bad, bad.readUInt16BE(1), ring, CTX));
  }
  try {
    openCredentials(blob, 1, parseKeyRing({ key: randomBytes(32).toString("base64") }), CTX);
    assert.fail("wrong key must not decrypt");
  } catch (err) {
    assert.ok(err instanceof CredentialCryptoError);
    assert.equal(String(err.message).includes("very-secret"), false);
    assert.equal(String(err.message).includes(KEY), false);
  }
});

test("push quantity: BigInt math stays exact at the limits", () => {
  assert.equal(computePushQuantity({ kind: "simple", available: "999999999999.9999" }, 1_000_000, null), 1_000_000);
  assert.equal(computePushQuantity({ kind: "simple", available: "5000000" }, 0, null), 1_000_000);
  assert.equal(computePushQuantity({ kind: "simple", available: "1000001.9999" }, 1, 1_000_000), 1_000_000);
  assert.equal(computePushQuantity({ kind: "simple", available: "-3" }, 0, null), 0);
  assert.equal(computePushQuantity({ kind: "simple", available: "0.9999" }, 0, null), 0);
  assert.equal(computePushQuantity({ kind: "simple", available: "10" }, 10, 5), 0);
  assert.throws(() => computePushQuantity({ kind: "simple", available: "1" }, 1_000_001, null), RangeError);
  assert.throws(() => computePushQuantity({ kind: "simple", available: "1" }, 0, 0), RangeError);
  assert.throws(() => computePushQuantity({ kind: "simple", available: "1" }, 0, 1_000_001), RangeError);
  assert.throws(() => computePushQuantity({ kind: "simple", available: "1" }, Number.NaN, null), RangeError);
  // Bundle component with fractional per-bundle quantity: floor(7 / 2.5) = 2.
  assert.equal(computePushQuantity({ kind: "bundle", components: [{ perBundle: "2.5", available: "7", tracked: true }] }, 0, null), 2);
  assert.equal(computePushQuantity({ kind: "bundle", components: [{ perBundle: "0", available: "7", tracked: true }] }, 0, null), null);
});

test("no legacy XML feeds: every payload builder is JSON and no XML feed types exist", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const bodies = [
    buildPutListingsItem("amazon_in", "A1SELLER", listing({ attributes: { productType: "SHIRT" } })),
    buildPatchInventory("amazon_in", "A1SELLER", "SKU-1", "SHIRT", 3, AMAZON_MARKETPLACE_IDS.amazon_in),
    buildJsonListingsFeed("A1SELLER", [{ sku: "A", operationType: "PATCH", productType: "SHIRT", quantity: 1 }]),
    buildFlipkartListing(listing({ attributes: { fsn: "F1" } }), { locationId: "L1" }, "ACTIVE", 0),
    buildFlipkartInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 1, attributes: { fsn: "F1" } }, { locationId: "L1" }),
  ];
  for (const body of bodies) {
    const text = JSON.stringify(body);
    assert.doesNotThrow(() => JSON.parse(text));
    assert.equal(/<\?xml|<AmazonEnvelope|<\/?Message>/i.test(text), false);
  }
  assert.equal(buildJsonListingsFeed("A1SELLER", [{ sku: "A", operationType: "DELETE" }]).header.version, "2.0");
  const dir = new URL("../../adapters/marketplace/", import.meta.url);
  const files = [...readdirSync(dir), ...readdirSync(new URL("live/", dir)).map((f) => `live/${f}`)].filter((f) => f.endsWith(".ts"));
  for (const f of files) {
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.equal(/POST_PRODUCT_DATA|POST_INVENTORY_AVAILABILITY_DATA|_FLAT_FILE_|feedType:\s*["']POST_/i.test(src), false, `${f} references a legacy feed type`);
  }
});

test("error redaction: adapter failures and sanitizer never echo credentials", async () => {
  const auth = { sellerId: "A1SELLER", lwaClientId: "client-id-AAAA1111", lwaClientSecret: "client-secret-BBBB2222", refreshToken: "Atzr|refresh-CCCC3333" };
  const leaky = {
    async send() {
      return {
        status: 400,
        body: { message: `invalid Authorization: Bearer ${auth.refreshToken} for ${auth.lwaClientSecret} buyer jane@example.com`, errors: [{ message: auth.lwaClientId }] },
      };
    },
  };
  const live = new LiveMarketplaceAdapter("amazon_in", "IN", auth, leaky);
  const results = [
    await live.createListing(listing({ attributes: { productType: "SHIRT" } })),
    await live.pushInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 1, attributes: { productType: "SHIRT" } }),
  ];
  for (const res of results) {
    assert.equal(res.ok, false);
    const text = sanitizeAdapterMessage(JSON.stringify(res));
    for (const secret of Object.values(auth)) assert.equal(text.includes(secret), false, `leaked ${secret}`);
    assert.equal(text.includes("jane@example.com"), false);
    assert.equal(JSON.stringify(res).includes("Atzr"), false);
  }
});
