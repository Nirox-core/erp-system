import assert from "node:assert/strict";
import { test } from "node:test";

import { LiveMarketplaceAdapter } from "../../adapters/marketplace/live/adapter.ts";
import { buildPatchListingsItem, buildPutListingsItem } from "../../adapters/marketplace/live/amazon.ts";
import { buildFlipkartCreate, buildFlipkartDeactivate, buildFlipkartInventory, buildFlipkartUpdate } from "../../adapters/marketplace/live/flipkart.ts";
import { readListingStatus, readWriteResponse } from "../../adapters/marketplace/live/response.ts";
import { buildWooCreate } from "../../adapters/marketplace/live/storefronts.ts";
import { SandboxMarketplaceAdapter } from "../../adapters/marketplace/sandbox.ts";
import { listingBusy, listingNeedsAction, listingStatusDisplayKey, listingStatusTone, parseListingStatus } from "../../lib/marketplace/display.ts";
import { computePushQuantity } from "../../lib/marketplace/stock-math.ts";
import { requireLive, storableIssues } from "../../lib/sync/listing-outcome.ts";

const attributes = { fsn: "TSHFSN1234567", hsn: "6109", procurementSlaDays: 2, shippingFeeLocal: "10", shippingFeeZonal: "30", shippingFeeNational: "50" };
const listing = (overrides = {}) => ({
  externalSku: "SKU-1", externalListingId: "LST1", title: "Tee", sellingPrice: "399.0000", mrp: "499.0000", currency: "INR", attributes,
  product: {
    sku: "SKU-1", name: "Tee", description: null, brand: "Acme", category: null, barcode: null, barcodeType: null, hsnSac: "6109", taxCode: "GST_12", uom: "ea",
    mrp: "499.0000", sellingPrice: "399.0000", weightKg: null, lengthCm: null, widthCm: null, heightCm: null,
  },
  ...overrides,
});
const FK_AUTH = { appId: "app-id-123456", appSecret: "app-secret-123456", locationId: "LOC1", sellerId: "SELLER1" };
const flipkart = (reply, seen = []) =>
  new LiveMarketplaceAdapter("flipkart", "IN", new Proxy(FK_AUTH, { get: (t, k) => t[k] ?? (typeof k === "string" ? `value-of-${k}` : undefined) }), {
    async send(request) {
      seen.push(request);
      return typeof reply === "function" ? reply(request) : reply;
    },
  });
const carriesStock = (value) => /inventory|locations|quantity|stock/i.test(JSON.stringify(value));

test("Flipkart edits never carry stock, whatever was edited and whatever quantity is known", () => {
  const edits = [
    {}, { title: "New title" }, { sellingPrice: "349" }, { mrp: "599" }, { sellingPrice: null, mrp: null },
    { attributes: { ...attributes, hsn: "6110" } }, { attributes: { ...attributes, procurementSlaDays: 5 } },
    { attributes: { ...attributes, shippingFeeLocal: "0", shippingFeeZonal: "0", shippingFeeNational: "0" } },
    { quantity: 0 }, { quantity: 7 }, { quantity: null },
  ];
  for (const edit of edits) {
    for (const status of ["ACTIVE", "INACTIVE"]) {
      const { url, body } = buildFlipkartUpdate(listing(edit), status);
      assert.match(url, /\/listings\/v3\/update$/);
      assert.equal(carriesStock(body), false, JSON.stringify(edit));
    }
  }
  assert.equal(carriesStock(buildFlipkartDeactivate({ externalSku: "SKU-1", externalListingId: null, attributes })), false);
});

test("Flipkart create sends the computed quantity (combos too) and refuses an unknown one", () => {
  const sent = (quantity) => buildFlipkartCreate(listing({ quantity }), { locationId: "LOC1" }).body["SKU-1"].locations;
  // Unexpired units come from the database; buffer and cap from computePushQuantity.
  assert.deepEqual(sent(computePushQuantity({ kind: "simple", available: "10" }, 2, null)), [{ id: "LOC1", status: "ENABLED", inventory: 8 }]);
  const combo = { kind: "bundle", buildable: "3", components: [{ perBundle: "2", available: "9", tracked: true }, { perBundle: "1", available: "50", tracked: true }] };
  assert.equal(sent(computePushQuantity(combo, 1, null))[0].inventory, 2);
  assert.equal(sent(computePushQuantity({ kind: "simple", available: "0" }, 0, null))[0].inventory, 0, "a real zero is sent");
  for (const unknown of [undefined, null, Number.NaN, -1, 1.5]) assert.throws(() => sent(unknown), RangeError);
  const push = buildFlipkartInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 4, attributes }, { locationId: "LOC1" });
  assert.deepEqual(push.body["SKU-1"].locations, [{ id: "LOC1", inventory: 4 }]);
});

test("other channels: an edit leaves stock out and a new listing never invents a zero", () => {
  const edit = buildPatchListingsItem("amazon_in", "A1", listing({ quantity: 0, attributes: { productType: "SHIRT" } }));
  assert.equal(edit.method, "PATCH");
  assert.equal(carriesStock(edit), false);
  assert.ok(edit.body.patches.some((p) => p.path === "/attributes/purchasable_offer"));
  const availability = (quantity) => buildPutListingsItem("amazon_in", "A1", listing({ quantity, attributes: { productType: "SHIRT" } })).body.attributes.fulfillment_availability;
  assert.equal(availability(undefined), undefined);
  assert.equal(availability(6)[0].quantity, 6);
  const woo = (quantity) => buildWooCreate("https://shop.example.com", listing({ quantity })).body;
  assert.deepEqual([woo(null).manage_stock, woo(null).stock_quantity], [false, undefined]);
  assert.deepEqual([woo(5).manage_stock, woo(5).stock_quantity], [true, 5]);
});

test("live adapter: create, update and inventory stay separate calls", async () => {
  const seen = [];
  const adapter = flipkart({ status: 200, body: { "SKU-1": { status: "success" } } }, seen);
  assert.equal((await adapter.updateListing(listing({ quantity: 0 }))).data.status, "live");
  assert.equal((await adapter.createListing(listing({ quantity: 8 }))).ok, true);
  assert.equal((await adapter.pushInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 3, attributes })).data.acknowledgedQuantity, 3);
  assert.deepEqual(seen.map((r) => new URL(r.url).pathname), ["/sellers/listings/v3/update", "/sellers/listings/v3", "/sellers/listings/v3/update/inventory"]);
  assert.deepEqual(seen.map((r) => carriesStock(r.body)), [false, true, true]);
  const unknown = await adapter.createListing(listing());
  assert.equal(unknown.error.code, "validation_failed");
  assert.equal(seen.length, 3, "nothing is sent when the quantity is unknown");
});

test("live adapter: a refusal inside HTTP 200 is a failure with the marketplace's own code and text", async () => {
  const refused = { "SKU-1": { status: "FAILURE", errors: [{ severity: "ERROR", code: 1042, description: "Selling price above MRP" }], attribute_errors: [{ severity: "ERROR", code: "HSN_INVALID", description: "HSN not valid", path: "tax.hsn" }] } };
  const adapter = flipkart({ status: 200, body: refused });
  for (const res of [
    await adapter.createListing(listing({ quantity: 8 })), await adapter.updateListing(listing()),
    await adapter.deactivateListing({ externalSku: "SKU-1", externalListingId: null }),
    await adapter.pushInventory({ externalSku: "SKU-1", externalListingId: null, quantity: 3 }),
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.error.retryable, false);
    assert.equal(res.error.message, "Selling price above MRP; HSN not valid");
    assert.deepEqual(res.error.issues.map((i) => [i.code, i.field]), [["1042", null], ["HSN_INVALID", "tax.hsn"]]);
  }
  for (const body of [null, {}, "ok", { "OTHER-SKU": { status: "success" } }, { "SKU-1": {} }, { "SKU-1": { status: "queued" } }]) {
    assert.equal((await flipkart({ status: 200, body }).updateListing(listing())).ok, false, JSON.stringify(body));
  }
  const echoed = await flipkart({ status: 400, body: { errors: [{ code: "BAD", description: `bad key ${FK_AUTH.appSecret}` }] } }).updateListing(listing());
  assert.equal(JSON.stringify(echoed).includes(FK_AUTH.appSecret), false);
  assert.equal(echoed.error.issues[0].code, "BAD");
});

test("response reader: Amazon and Shopify refusals, warnings, unknown bodies", () => {
  const kind = (contract, body) => readWriteResponse(contract, body, "SKU-1").kind;
  assert.equal(kind("sp_api", { status: "ACCEPTED", issues: [{ severity: "WARNING", code: "1", message: "w" }] }), "accepted");
  assert.equal(kind("sp_api", { status: "INVALID" }), "rejected");
  assert.equal(kind("sp_api", { status: "ACCEPTED", issues: [{ severity: "ERROR", code: "90220", message: "Brand required" }] }), "rejected");
  assert.equal(kind("sp_api", {}), "unconfirmed");
  assert.equal(kind("shopify_admin", { data: { productSet: { product: { id: "1" }, userErrors: [] } } }), "accepted");
  assert.equal(kind("shopify_admin", { data: { productSet: { userErrors: [{ field: ["input", "title"], message: "Title is blank" }] } } }), "rejected");
  assert.equal(kind("shopify_admin", { errors: [{ message: "Field does not exist" }] }), "rejected");
  assert.equal(kind("shopify_admin", { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] }), "throttled");
  assert.equal(kind("shopify_admin", { data: { inventorySetQuantities: { userErrors: [] } } }), "accepted");
  assert.equal(kind("shopify_admin", { data: { productSet: { product: null, userErrors: [] } } }), "unconfirmed");
  assert.equal(kind("shopify_admin", {}), "unconfirmed");
  assert.equal(kind("flipkart_v3", { "SKU-1": { status: "warning", errors: [{ severity: "WARNING", code: 1, description: "w" }] } }), "accepted");
  assert.equal(kind("stub", { status: "success" }), "unconfirmed");
  assert.equal(readListingStatus("flipkart_v3", { available: { "SKU-1": { listing_status: "ACTIVE" } } }, "SKU-1"), "live");
  assert.equal(readListingStatus("flipkart_v3", { unavailable: ["SKU-1"] }, "SKU-1"), "pending");
  assert.equal(readListingStatus("sp_api", { summaries: [{ status: ["BUYABLE"] }], issues: [{ severity: "ERROR", code: "1", message: "x" }] }, "SKU-1"), "rejected");
});

test("only a confirmed live result counts as success", () => {
  const result = (status, issues = []) => ({ ok: true, httpStatus: 200, data: { externalListingId: "L1", status, issues } });
  assert.equal(requireLive(result("live")).ok, true);
  for (const status of ["rejected", "inactive", "pending"]) assert.equal(requireLive(result(status)).ok, false, status);
  const r = requireLive(result("rejected", [{ code: "QC_FAIL", field: null, message: "Image quality" }]));
  assert.deepEqual([r.error.code, r.error.message, r.error.issues[0].code], ["validation_failed", "Image quality", "QC_FAIL"]);
});

test("status mapper: rejected, failed and unknown states never read as Live", () => {
  assert.equal(listingStatusDisplayKey(parseListingStatus("live")), "listingStatus.live");
  for (const raw of ["rejected", "error", "failed", "dead", "", "LIVE", "toString"]) {
    const status = parseListingStatus(raw);
    assert.equal(listingNeedsAction(status), true, raw);
    assert.equal(listingStatusDisplayKey(status), "listingStatus.actionRequired", raw);
    assert.equal(listingStatusTone(status), "warning", raw);
  }
  for (const raw of ["draft", "queued", "deactivating", "inactive"]) assert.notEqual(listingStatusDisplayKey(parseListingStatus(raw)), "listingStatus.live");
});

test("sandbox Flipkart mirrors the live rules", async () => {
  const sandbox = new SandboxMarketplaceAdapter("flipkart", "IN", "conn-1");
  assert.equal((await sandbox.createListing(listing({ quantity: 8 }))).ok, true);
  assert.equal((await sandbox.createListing(listing())).error.issues[0].code, "stock_quantity_unknown");
  assert.equal((await sandbox.updateListing(listing())).ok, true, "an edit needs no quantity");
  assert.equal((await sandbox.updateListing(listing({ externalSku: "SBX-REJECT-1" }))).error.issues[0].code, "listing_rejected");
});

test("a long refusal is trimmed to what can be stored, without half characters or control characters", () => {
  const kept = storableIssues(Array.from({ length: 50 }, (_, i) => ({ code: `E${i}`, field: "a\u0000b", message: `${"word ".repeat(59)}abcd\u{1F600}` })));
  assert.ok(kept.length >= 10 && kept.length < 50);
  assert.equal(kept[0].code, "E0");
  const text = JSON.stringify(kept);
  assert.ok(text.length < 6000);
  assert.doesNotMatch(text, /\\ud[89a-f]|\\u0000/i);
  assert.equal(kept[0].field, "a b");
});

test("a key at the cut of a long message is redacted, not halved", async () => {
  const errors = [{ code: "BAD", description: `${"x ".repeat(145)}${FK_AUTH.appSecret}` }];
  const res = await flipkart({ status: 400, body: { errors } }).updateListing(listing());
  assert.equal(res.error.message.includes(FK_AUTH.appSecret.slice(0, 6)), false);
  const woo = await new LiveMarketplaceAdapter("woocommerce", "GLOBAL", new Proxy({ storeUrl: "https://shop.example.com" }, { get: (t, k) => t[k] ?? `value-of-${String(k)}` }), {
    send: async () => ({ status: 400, body: { code: "product_invalid_sku", message: "Duplicate SKU" } }),
  }).createListing(listing({ quantity: 1 }));
  assert.deepEqual([woo.error.issues[0].code, woo.error.message], ["product_invalid_sku", "Duplicate SKU"]);
});

test("taking down an item that is already gone is done; editing it is not", async () => {
  const gone = flipkart({ status: 404, body: null });
  assert.equal((await gone.deactivateListing({ externalSku: "SKU-1", externalListingId: null })).data.status, "inactive");
  assert.equal((await gone.updateListing(listing())).error.code, "not_found");
});

test("a waiting listing job locks the listing; a stock push does not", () => {
  const busy = (status, jobType) => listingBusy({ status, pendingJob: jobType ? { id: "1", jobType, status: "queued" } : null });
  assert.deepEqual([busy("queued"), busy("deactivating"), busy("rejected", "listing_update")], [true, true, true]);
  assert.deepEqual([busy("live"), busy("rejected"), busy("live", "inventory_push")], [false, false, false]);
});
