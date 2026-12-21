import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { createCourierAdapter } from "../../adapters/courier/index.ts";
import { COURIERS } from "../../adapters/courier/registry.ts";
import { COURIER_PROVIDER_IDS } from "../../adapters/courier/types.ts";
import { parseSignedWebhook, signWebhook, verifyWebhookSignature, WEBHOOK_SIGNATURE_HEADER } from "../../adapters/courier/webhook.ts";
import { toCm, toKg } from "../../lib/catalog/units.ts";
import {
  channelCredentialContext,
  courierCredentialContext,
  courierWebhookContext,
  CredentialCryptoError,
  maskSecret,
  openCredentials,
  parseKeyRing,
  sealCredentials,
} from "../../lib/crypto/aead.ts";
import { billableWeight, volumetricKg } from "../../lib/logistics/billable-weight.ts";
import { code128Values, code128Widths } from "../../lib/logistics/code128.ts";
import { labelOutcome } from "../../lib/logistics/label-response.ts";
import { renderManifest, renderPackingSlip, renderShippingLabel } from "../../lib/logistics/label.ts";
import { canChangeShippingMode, configuredAppOrigin, orderShippingMode, trackingUrl } from "../../lib/logistics/routing.ts";
import { matchingRules, ruleConditionsSchema } from "../../lib/logistics/rules.ts";
import { isTrackingLinkShape, toPublicTracking } from "../../lib/logistics/tracking-dto.ts";

const box = (weightKg, lengthCm, widthCm, heightCm) => ({ weightKg, lengthCm, widthCm, heightCm });

// --- billable weight ----------------------------------------------------------
test("billable weight takes the larger of dead and volumetric weight per carton", () => {
  const w = billableWeight([box("1", "30", "20", "10"), box("5", "30", "20", "10")], "5000", "cm3_per_kg");
  assert.deepEqual(w.boxes.map((b) => [b.volumetricKg, b.billableKg]), [["1.2000", "1.2000"], ["1.2000", "5.0000"]]);
  // Summed per carton (6.2), not max(total dead 6, total volumetric 2.4).
  assert.equal(w.billableKg, "6.2000");
  assert.equal(w.deadKg, "6.0000");
  assert.equal(w.volumetricKg, "2.4000");
});

test("imperial divisor and unit conversion are exact, without float drift", () => {
  const side = toCm("12", "in");
  assert.equal(Number(side), 30.48);
  // 1728 in3 / 139 = 12.43165... lb = 5.6389 kg
  assert.equal(volumetricKg(box("1", side, side, side), "139", "in3_per_lb"), "5.6389");
  assert.equal(Number(toKg("10", "lb")), 4.5359);
  // 0.1 + 0.2 style inputs stay exact.
  assert.equal(billableWeight([box("0.1", "1", "1", "1"), box("0.2", "1", "1", "1")], "5000", "cm3_per_kg").billableKg, "0.3000");
  assert.throws(() => billableWeight([box("1", "1", "1", "1")], "0", "cm3_per_kg"));
});

// --- rules --------------------------------------------------------------------
const rule = (id, priority, conditions, extra = {}) => ({
  id, name: id, priority, isActive: true, createdAt: "2026-01-01T00:00:00Z", courierConnectionId: "c1", serviceCode: null, conditions, ...extra,
});
const facts = (over = {}) => ({
  channel: "shopify", paymentType: "cod", isB2b: false, orderValue: "999.50", country: "IN", region: "27", postalCode: "411001",
  billableWeightKg: () => "2.0000", ...over,
});

test("rules: priority order, inactive rules and every condition type", () => {
  const rules = [
    rule("catch-all", 100, {}),
    rule("light", 10, { minWeightKg: "0", maxWeightKg: "2" }),
    rule("off", 1, {}, { isActive: false }),
    rule("heavy", 5, { minWeightKg: "2.0001" }),
    rule("b2b", 2, { isB2b: true }),
    rule("cod-pune", 20, { paymentTypes: ["cod"], postalPrefixes: ["411"], countries: ["IN"], regions: ["27"], channels: ["shopify"], maxOrderValue: "999.50" }),
  ];
  assert.deepEqual(matchingRules(rules, facts()).map((r) => r.id), ["light", "cod-pune", "catch-all"]);
  assert.deepEqual(matchingRules(rules, facts({ isB2b: true, paymentType: "credit", billableWeightKg: () => "9" })).map((r) => r.id), ["b2b", "heavy", "catch-all"]);
});

test("rules: unknown value, weight or destination never matches a condition on it", () => {
  const rules = [rule("value", 1, { minOrderValue: "0" }), rule("weight", 2, { minWeightKg: "0" }), rule("country", 3, { countries: ["IN"] })];
  assert.deepEqual(matchingRules(rules, facts({ orderValue: null, country: null, billableWeightKg: () => null })), []);
});

test("rule conditions: unknown keys and reversed ranges are refused", () => {
  assert.equal(ruleConditionsSchema.safeParse({ chanels: ["amazon"] }).success, false);
  assert.equal(ruleConditionsSchema.safeParse({ minWeightKg: "5", maxWeightKg: "1" }).success, false);
  assert.equal(ruleConditionsSchema.safeParse({ countries: ["in"] }).data.countries[0], "IN");
});

// --- routing ------------------------------------------------------------------
test("marketplace-managed orders are detected before a courier can be booked", () => {
  const mode = (source, channel, shippingMode = null) => orderShippingMode({ source, channel, shippingMode });
  assert.equal(mode("marketplace", "flipkart", "self_ship"), "marketplace_managed");
  assert.equal(mode("marketplace", "amazon"), "marketplace_managed");
  assert.equal(mode("marketplace", "amazon", "self_ship"), "self_ship");
  assert.equal(mode("marketplace", "shopify"), "self_ship");
  assert.equal(mode("b2b", "b2b_wholesale"), "self_ship");
  assert.equal(canChangeShippingMode({ source: "marketplace", channel: "flipkart" }), false);
});

test("tracking link needs an https base and encodes its parts", () => {
  assert.equal(trackingUrl("https://erp.test", "acme", "AWB1"), "https://erp.test/track/acme/AWB1");
  assert.equal(trackingUrl("http://erp.test", "acme", "AWB1"), null);
  assert.equal(trackingUrl(undefined, "acme", "AWB1"), null);
  assert.equal(trackingUrl("not a url", "acme", "AWB1"), null);
});

// --- credentials --------------------------------------------------------------
test("courier credentials are bound to tenant, connection, carrier and profile", () => {
  const ring = parseKeyRing({ key: randomBytes(32).toString("base64") });
  const ctx = courierCredentialContext("t1", "c1", "delhivery", "b2c_express");
  const { blob, keyVersion } = sealCredentials({ apiToken: "super-secret-token-1234" }, ring, ctx);
  assert.equal(blob.includes(Buffer.from("super-secret")), false);
  assert.deepEqual(openCredentials(blob, keyVersion, ring, ctx), { apiToken: "super-secret-token-1234" });
  for (const other of [
    courierCredentialContext("t2", "c1", "delhivery", "b2c_express"),
    courierCredentialContext("t1", "c2", "delhivery", "b2c_express"),
    courierCredentialContext("t1", "c1", "bluedart", "b2c_express"),
    courierCredentialContext("t1", "c1", "delhivery", "b2b_surface"),
    courierWebhookContext("t1", "c1"),
    channelCredentialContext("t1", "c1", "delhivery"),
  ]) {
    assert.throws(() => openCredentials(blob, keyVersion, ring, other), (e) => e instanceof CredentialCryptoError && e.code === "decrypt_failed");
  }
  const flipped = Buffer.from(blob);
  flipped[flipped.length - 1] ^= 1;
  assert.throws(() => openCredentials(flipped, keyVersion, ring, ctx), CredentialCryptoError);
  assert.equal(maskSecret("super-secret-token-1234"), "••••1234");
  assert.equal(maskSecret("short"), "••••");
});

// --- webhooks -----------------------------------------------------------------
const SECRET = "whsec_0123456789abcdef0123456789abcdef";
const NOW = Date.parse("2026-12-20T10:00:00Z");
const TS = NOW / 1000;
const BODY = JSON.stringify({ events: [{ awb: "AWB12345", status: "in_transit", event_at: "2026-12-20T09:59:00Z", location: "Pune Hub" }] });

test("webhook signature: fails closed on missing secret, wrong key, tampering and stale time", () => {
  const header = signWebhook(SECRET, BODY, TS);
  const check = (over) => verifyWebhookSignature({ secret: SECRET, header, rawBody: BODY, now: NOW, ...over });
  assert.equal(check({}), true);
  assert.equal(check({ secret: "" }), false);
  assert.equal(check({ secret: "short" }), false);
  assert.equal(check({ secret: SECRET.replace("0", "1") }), false);
  assert.equal(check({ header: undefined }), false);
  assert.equal(check({ header: "t=1,v1=zz" }), false);
  assert.equal(check({ rawBody: BODY.replace("in_transit", "delivered") }), false);
  assert.equal(check({ header: header.replace(`t=${TS}`, `t=${TS + 1}`) }), false);
  assert.equal(check({ now: NOW + 301_000 }), false);
  assert.equal(check({ now: NOW + 299_000 }), true);
});

test("webhook parsing: signature before body, stable dedupe key, strict shape", () => {
  const parse = (rawBody, header = signWebhook(SECRET, rawBody, TS)) =>
    parseSignedWebhook({ secret: SECRET, rawBody, headers: { [WEBHOOK_SIGNATURE_HEADER]: header }, now: NOW });
  const a = parse(BODY);
  assert.equal(a.ok, true);
  assert.equal(a.data[0].status, "in_transit");
  assert.equal(a.data[0].dedupeKey, parse(BODY).data[0].dedupeKey);
  assert.equal(parse("{oops", "t=1,v1=x").error.code, "signature_invalid");
  assert.equal(parse("{oops").error.code, "payload_invalid");
  assert.equal(parse(JSON.stringify({ events: [{ awb: "AWB12345", status: "teleported", event_at: "2026-12-20T09:59:00Z" }] })).error.code, "payload_invalid");
  assert.equal(parse(JSON.stringify({ events: [] })).error.code, "payload_invalid");
});

// --- adapters -----------------------------------------------------------------
const shipment = (over = {}) => ({
  id: "11111111-1111-4111-8111-111111111111", awb: null, carrier: "Delhivery", serviceCode: "x", serviceName: "Express", orderNumber: "SO-1",
  labelFormat: "thermal_4x6", paymentMode: "cod", codAmount: "500.0000", currency: "INR", billableWeightKg: "1.2000", ewayBillNumber: null,
  from: { name: "Seller", phone: null, line1: "1 A", line2: null, city: "Mumbai", region: "27", postalCode: "400001", countryCode: "IN" },
  to: { name: "Buyer (A)", phone: "+919999999999", line1: "2 B", line2: null, city: "Pune", region: "27", postalCode: "411001", countryCode: "IN" },
  boxes: [1, 2].map((number) => ({ number, weightKg: "1.0000", lengthCm: "30.0000", widthCm: "20.0000", heightCm: "10.0000", childAwb: null })),
  ...over,
});
const target = (over = {}) => ({ provider: "delhivery", profile: "b2c_express", region: "IN", connectionId: "c1", sandbox: true, ...over });
const isPdf = (bytes) => Buffer.from(bytes).subarray(0, 5).toString() === "%PDF-" && Buffer.from(bytes).includes("%%EOF");

test("live adapters fail closed for every carrier and never answer like the sandbox", async () => {
  const auth = Object.fromEntries(Object.values(COURIERS).flatMap((c) => c.credentialFields.map((f) => [f.key, "x"])));
  for (const provider of COURIER_PROVIDER_IDS.filter((p) => p !== "manual_transport")) {
    const t = target({ provider, region: COURIERS[provider].regions[0], sandbox: false });
    const calls = (a) => [
      a.testConnection(), a.checkServiceability({}), a.getRates({}), a.createShipment(shipment()), a.generateLabel(shipment()), a.schedulePickup({}),
      a.generateManifest({}), a.cancelShipment(shipment()), a.getTracking({}), a.submitNdrAction({}),
    ];
    for (const r of await Promise.all(calls(createCourierAdapter(t, { enabled: false, auth })))) assert.equal(r.error.code, "courier_live_not_enabled");
    for (const r of await Promise.all(calls(createCourierAdapter(t, { enabled: true, auth: null })))) assert.equal(r.error.code, "credentials_missing");
    for (const r of await Promise.all(calls(createCourierAdapter(t, { enabled: true, auth })))) assert.equal(r.error.code, "not_supported");
  }
});

test("sandbox: serviceability rules, rates, idempotent AWB, child AWBs and outage", async () => {
  const a = createCourierAdapter(target(), { enabled: false, auth: null });
  const origin = { postalCode: "400001", countryCode: "IN" };
  const area = async (postalCode) => (await a.checkServiceability({ origin, destination: { postalCode, countryCode: "IN" } })).data;
  assert.equal((await area("411000")).serviceable, false);
  assert.equal((await area("411999")).cod, false);
  assert.equal((await area("411888")).reversePickup, false);
  const rates = await a.getRates({ origin, destination: { postalCode: "411001", countryCode: "IN" }, billableWeightKg: "1.2000", paymentMode: "cod", codAmount: "500" });
  assert.equal(rates.ok, true);
  assert.ok(rates.data.length > 0 && rates.data.every((q) => /^\d+\.\d{2}$/.test(q.amount) && q.currency === "INR"));
  const first = await a.createShipment(shipment());
  assert.deepEqual(first, await a.createShipment(shipment()));
  assert.match(first.data.awb, /^SBXDL[0-9A-F]{12}$/);
  assert.deepEqual(first.data.childAwbs, [`${first.data.awb}-1`, `${first.data.awb}-2`]);
  const down = await a.createShipment(shipment({ orderNumber: "SO-SBX-DOWN" }));
  assert.equal(down.error.retryable, true);
  assert.equal((await a.generateLabel(shipment())).ok, false);
});

// --- documents ----------------------------------------------------------------
test("labels, manifests and packing slips are PDFs; barcodes are valid Code 128", () => {
  const s = shipment({ awb: "SBXDL0123456789AB" });
  for (const labelFormat of ["thermal_4x6", "a4"]) assert.ok(isPdf(renderShippingLabel({ ...s, labelFormat }, { sandbox: true })));
  assert.ok(isPdf(renderManifest({
    manifestNumber: "MF-000001", carrier: "Delhivery", sellerName: "Seller", location: "WH", createdAt: "2026-12-20 10:00", sandbox: true,
    shipments: Array.from({ length: 60 }, (_, i) => ({ awb: `AWB${i}000`, orderNumber: `SO-${i}`, boxes: 1, weightKg: "1", destination: "Pune", codAmount: "0", currency: "INR" })),
  })));
  assert.ok(isPdf(renderPackingSlip({
    orderNumber: "SO-1", awb: s.awb, carrier: "X", lrNumber: "LR1", vehicleNumber: "MH12AB1234", ewayBillNumber: "123456789012", ewayBillValidUntil: "2026-12-22",
    sellerName: "Seller", to: s.to, boxes: s.boxes.map((b) => ({ ...b, contents: [{ sku: "P1", name: "Shirt", quantity: "2.0000" }] })),
  })));
  // Start B, data, checksum, stop. "A" = 33: (104 + 33) % 103 = 34.
  assert.deepEqual(code128Values("A"), [104, 33, 34, 106]);
  assert.equal(code128Widths("A").reduce((x, y) => x + y, 0), 11 * 3 + 13);
  assert.throws(() => code128Values("é"));
});

// --- public tracking ----------------------------------------------------------
test("public tracking DTO drops every field that is not on the allowlist", () => {
  const { tracking, server } = toPublicTracking({
    awb: "SBXDL0123456789AB", carrier: "Delhivery", status: "in_transit", estimated_delivery_at: null, delivered_at: null, box_count: 1, sandbox: true,
    destination: { city: "Pu•••", region: "27", country: "IN", line1: "LEAK-street", postal_code: "LEAK-411001" },
    seller: { name: "Seller", accent_color: null, support_email: "help@seller.test", support_phone: null, margin_pct: "LEAK-40" },
    events: [{ status: "in_transit", at: "2026-12-20T10:00:00Z", location: "Hub", description: "LEAK-Asha", raw_payload: "LEAK" }],
    server: { tenant_id: "1b000000-0000-4000-8000-00000000000a", logo_path: "p/logo.png", timezone: null },
    cost_price: "LEAK-1", customer_phone: "LEAK-999", customer_email: "LEAK@x", quoted_freight: "LEAK-45", credentials: "LEAK",
  });
  const json = JSON.stringify(tracking);
  assert.equal(json.includes("LEAK"), false);
  assert.equal(json.includes("1b000000"), false);
  assert.equal(json.includes("logo.png"), false);
  assert.equal(server.timeZone, "UTC");
  assert.throws(() => toPublicTracking({ awb: "x" }));
  assert.equal(isTrackingLinkShape("acme", "../../etc"), false);
  assert.equal(isTrackingLinkShape("Acme'", "AWB12345"), false);
  assert.equal(isTrackingLinkShape("acme", "AWB12345"), true);
});

// --- label button and public origin -------------------------------------------
test("label responses: an opaque redirect or a direct PDF opens, 409 is still generating", () => {
  assert.equal(labelOutcome({ type: "opaqueredirect", status: 0, ok: false }), "open");
  assert.equal(labelOutcome({ type: "basic", status: 200, ok: true }), "open");
  assert.equal(labelOutcome({ type: "basic", status: 409, ok: false }), "pending");
  for (const status of [401, 403, 404, 500]) assert.equal(labelOutcome({ type: "basic", status, ok: false }), "unavailable");
});

test("copyable URLs use a full https or local origin, falling back to the next candidate", () => {
  assert.equal(configuredAppOrigin("https://app.example.com/some/path/", "https://other.example.com"), "https://app.example.com");
  assert.equal(configuredAppOrigin("", "http://127.0.0.1:3100/"), "http://127.0.0.1:3100");
  assert.equal(configuredAppOrigin("app.example.com", undefined, "http://localhost:3000"), "http://localhost:3000");
  assert.equal(configuredAppOrigin("http://app.example.com", "javascript:alert(1)"), undefined);
  assert.equal(configuredAppOrigin(), undefined);
});
