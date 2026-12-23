import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

import { resolveNotificationAdapter } from "../../adapters/notification/index.ts";
import { buildOutboundMessage, plainText, renderText, slackPayload } from "../../adapters/notification/format.ts";
import { classifyHttpStatus, createLiveAdapter } from "../../adapters/notification/live.ts";
import {
  CredentialCryptoError,
  marketplaceWebhookContext,
  notificationChannelContext,
  openCredentials,
  parseKeyRing,
  pushSubscriptionContext,
  sealCredentials,
} from "../../lib/crypto/aead.ts";
import { notificationDedupeKey, outboxKey } from "../../lib/notifications/dedupe.ts";
import { canSeeAlertMoney, toNotificationDTO, toPayloadDTO } from "../../lib/notifications/dto.ts";
import { canSeeNotification, DEEP_LINKS, eventRoles, eventSeverity, isSafeDeepLink, listLink, NOTIFICATION_EVENT_TYPES } from "../../lib/notifications/events.ts";
import {
  parseAmazonOrderChange,
  parseFlipkartWebhook,
  parseShopifyWebhook,
  parseWooWebhook,
  signBase64Hmac,
  verifyBase64Hmac,
  verifyFlipkartSignature,
  toIngestPayload,
} from "../../lib/notifications/marketplace-events.ts";
import { parseProviderSettings, parseProviderTarget } from "../../lib/notifications/providers.ts";
import { deliverAfter, quietHoursEnd, safeTimeZone } from "../../lib/notifications/quiet-hours.ts";
import { channelSaveSchema, preferencesSchema, settingsSchema, simulateSchema } from "../../lib/notifications/schemas.ts";
import { checkOutboundUrl, checkPushEndpoint, checkSlackWebhookUrl } from "../../lib/notifications/ssrf.ts";
import { replaySurge, sumByCurrency } from "../../lib/notifications/surge.ts";

const ring = parseKeyRing({ key: randomBytes(32).toString("base64") });
const SECRET = "whsec_" + "k".repeat(40);
const utc = (y, mo, d, h, mi = 0) => new Date(Date.UTC(y, mo - 1, d, h, mi));

// ---------------------------------------------------------------------------
// Quiet hours (tenant timezone, overnight windows, DST)
// ---------------------------------------------------------------------------
test("quiet hours: overnight IST window defers to 07:00 local, same or next day", () => {
  // 23:30 IST (18:00Z) -> 07:00 IST next day = 01:30Z
  assert.equal(quietHoursEnd(utc(2026, 1, 1, 18), "Asia/Kolkata", "22:00", "07:00")?.toISOString(), "2026-01-02T01:30:00.000Z");
  // 04:30 IST (23:00Z previous UTC day) -> 07:00 IST the same local day
  assert.equal(quietHoursEnd(utc(2026, 1, 1, 23), "Asia/Kolkata", "22:00", "07:00")?.toISOString(), "2026-01-02T01:30:00.000Z");
  // 11:30 IST: outside the window
  assert.equal(quietHoursEnd(utc(2026, 1, 1, 6), "Asia/Kolkata", "22:00", "07:00"), null);
  // Boundaries: start inclusive, end exclusive
  assert.notEqual(quietHoursEnd(utc(2026, 1, 1, 16, 30), "Asia/Kolkata", "22:00", "07:00"), null);
  assert.equal(quietHoursEnd(utc(2026, 1, 2, 1, 30), "Asia/Kolkata", "22:00", "07:00"), null);
});

test("quiet hours: same-day window, DST transition and invalid input", () => {
  assert.equal(quietHoursEnd(utc(2026, 1, 1, 13), "UTC", "12:00", "14:00")?.toISOString(), "2026-01-01T14:00:00.000Z");
  assert.equal(quietHoursEnd(utc(2026, 1, 1, 15), "UTC", "12:00", "14:00"), null);
  // New York springs forward on 2026-03-08: 03:30 EDT -> 06:00 EDT = 10:00Z
  assert.equal(quietHoursEnd(utc(2026, 3, 8, 7, 30), "America/New_York", "01:00", "06:00")?.toISOString(), "2026-03-08T10:00:00.000Z");
  assert.equal(quietHoursEnd(utc(2026, 1, 1, 13), "UTC", "12:00", "12:00"), null);
  assert.equal(quietHoursEnd(utc(2026, 1, 1, 13), "UTC", "25:00", "12:00"), null);
  assert.equal(safeTimeZone("Not/AZone"), "UTC");
  assert.equal(safeTimeZone(null), "UTC");
});

test("quiet hours: critical alerts and bypass rules send immediately", () => {
  const now = utc(2026, 1, 1, 18);
  const quiet = { enabled: true, start: "22:00", end: "07:00", allowCritical: true };
  assert.equal(deliverAfter({ now, timeZone: "Asia/Kolkata", quiet, severity: "warning", bypassQuietHours: false }).deferred, true);
  assert.equal(deliverAfter({ now, timeZone: "Asia/Kolkata", quiet, severity: "critical", bypassQuietHours: false }).deferred, false);
  assert.equal(deliverAfter({ now, timeZone: "Asia/Kolkata", quiet: { ...quiet, allowCritical: false }, severity: "critical", bypassQuietHours: false }).deferred, true);
  assert.equal(deliverAfter({ now, timeZone: "Asia/Kolkata", quiet, severity: "info", bypassQuietHours: true }).deferred, false);
  assert.equal(deliverAfter({ now, timeZone: "Asia/Kolkata", quiet: { ...quiet, enabled: false }, severity: "info", bypassQuietHours: false }).deferred, false);
});

// ---------------------------------------------------------------------------
// Surge batching
// ---------------------------------------------------------------------------
test("surge: five orders stay individual, the sixth within 5 minutes collapses all into one summary", () => {
  const t0 = Date.UTC(2026, 0, 1, 10);
  const at = (...s) => s.map((x) => t0 + x * 1000);
  assert.deepEqual(replaySurge(at(0, 1, 2, 3, 4), { windowSeconds: 300, threshold: 5 }), { individual: 5, batches: [] });
  const burst = replaySurge(at(0, 1, 2, 3, 4, 5, 6), { windowSeconds: 300, threshold: 5 });
  assert.equal(burst.individual, 0);
  assert.equal(burst.batches.length, 1);
  assert.equal(burst.batches[0].count, 7);
  assert.equal(burst.batches[0].endsAt - burst.batches[0].opensAt, 300_000);
  // After the window closes, a new event is individual again
  const later = replaySurge(at(0, 1, 2, 3, 4, 5, 6, 400), { windowSeconds: 300, threshold: 5 });
  assert.equal(later.individual, 1);
  // Spread-out events never batch
  assert.deepEqual(replaySurge(at(0, 100, 200, 400, 500, 700, 800), { windowSeconds: 300, threshold: 5 }).batches, []);
});

test("surge: combined total per currency uses exact decimals and ignores malformed amounts", () => {
  assert.deepEqual(
    sumByCurrency([
      { amount: "10.5", currency: "INR" },
      { amount: "0.0001", currency: "INR" },
      { amount: "0.1", currency: "USD" },
      { amount: "0.2", currency: "USD" },
      { amount: "1e3", currency: "USD" },
      { amount: "5", currency: "usd" },
      { amount: 7, currency: "INR" },
    ]),
    { INR: "10.5001", USD: "0.3000" }
  );
});

// ---------------------------------------------------------------------------
// SSRF
// ---------------------------------------------------------------------------
test("ssrf: Slack webhooks only on hooks.slack.com over https:443", () => {
  assert.equal(checkSlackWebhookUrl("https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXX").ok, true);
  for (const [url, reason] of [
    ["http://hooks.slack.com/services/T000/B000/XXXXXXXX", "https_required"],
    ["https://hooks.slack.com:8443/services/T000/B000/XXXXXXXX", "port_not_allowed"],
    ["https://user:pw@hooks.slack.com/services/T000/B000/XXXXXXXX", "credentials_in_url"],
    ["https://169.254.169.254/latest/meta-data", "private_host"],
    ["https://127.0.0.1/services/x", "private_host"],
    ["https://2130706433/services/x", "private_host"],
    ["https://0x7f.1/services/x", "private_host"],
    ["https://[::1]/services/x", "private_host"],
    ["https://localhost/services/x", "private_host"],
    ["https://metadata.google.internal/x", "private_host"],
    ["https://hooks.slack.com.evil.example/services/T000/B000/XXXXXXXX", "host_not_allowed"],
    ["https://hooks.slack.com/api/other", "path_not_allowed"],
    ["javascript:alert(1)", "https_required"],
    ["not a url", "invalid_url"],
  ]) {
    const r = checkSlackWebhookUrl(url);
    assert.equal(r.ok, false, url);
    assert.equal(r.ok ? null : r.reason, reason, url);
  }
});

test("ssrf: push endpoints only on known push services; public IPs are still refused", () => {
  assert.equal(checkPushEndpoint("https://fcm.googleapis.com/fcm/send/abc").ok, true);
  assert.equal(checkPushEndpoint("https://wns2-par02p.notify.windows.com/w/?token=abc").ok, true);
  assert.equal(checkPushEndpoint("https://evil.example/push").ok, false);
  assert.equal(checkPushEndpoint("https://10.0.0.5/push").ok, false);
  const pub = checkOutboundUrl("https://8.8.8.8/", { allowHost: () => true });
  assert.equal(pub.ok ? null : pub.reason, "ip_literal");
});

test("providers: target and secrets validated per provider, SSRF applied to Slack URLs, errors never echo secrets", () => {
  const ok = parseProviderSettings("slack_webhook", { target: {}, secrets: { webhook_url: "https://hooks.slack.com/services/T0/B0/abcdefghijkl" } });
  assert.equal(ok.ok, true);
  const bad = parseProviderSettings("slack_webhook", { target: {}, secrets: { webhook_url: "https://169.254.169.254/latest" } });
  assert.equal(bad.ok, false);
  assert.ok(!JSON.stringify(bad).includes("169.254"));
  const tg = parseProviderSettings("telegram_bot", { target: { chat_id: "-1001234567890" }, secrets: { bot_token: "123456789:" + "A".repeat(35) } });
  assert.equal(tg.ok, true);
  assert.equal(parseProviderTarget("telegram_bot", { chat_id: "not a chat" }).ok, false);
  assert.equal(parseProviderTarget("smtp", { host: "10.0.0.1", port: 587, username: "u", from_address: "a@b.co" }).ok, false);
  assert.equal(parseProviderTarget("smtp", { host: "smtp.example.com", port: 25, username: "u", from_address: "a@b.co" }).ok, false);
  // Unknown keys are rejected (no smuggling secrets into the plain target column).
  assert.equal(parseProviderTarget("telegram_bot", { chat_id: "12345", bot_token: "x" }).ok, false);
});

// ---------------------------------------------------------------------------
// AAD-bound channel credential encryption
// ---------------------------------------------------------------------------
test("credentials: channel / push / webhook blobs open only in their own AAD context", () => {
  const tenant = randomUUID();
  const config = randomUUID();
  const ctx = notificationChannelContext(tenant, config, "slack", "slack_webhook");
  const { blob, keyVersion } = sealCredentials({ webhook_url: "https://hooks.slack.com/services/T/B/x" }, ring, ctx);
  assert.deepEqual(openCredentials(blob, keyVersion, ring, ctx), { webhook_url: "https://hooks.slack.com/services/T/B/x" });
  assert.ok(!blob.toString("utf8").includes("hooks.slack.com"));
  for (const other of [
    notificationChannelContext(randomUUID(), config, "slack", "slack_webhook"),
    notificationChannelContext(tenant, randomUUID(), "slack", "slack_webhook"),
    notificationChannelContext(tenant, config, "telegram", "telegram_bot"),
    pushSubscriptionContext(tenant, config, randomUUID()),
    marketplaceWebhookContext(tenant, config, "shopify"),
  ]) {
    assert.throws(() => openCredentials(blob, keyVersion, ring, other), (e) => e instanceof CredentialCryptoError && e.code === "decrypt_failed");
  }
  // Push subscriptions are bound to their owner.
  const sub = randomUUID();
  const owner = randomUUID();
  const p = sealCredentials({ endpoint: "https://fcm.googleapis.com/x", p256dh: "k", auth: "a" }, ring, pushSubscriptionContext(tenant, sub, owner));
  assert.throws(() => openCredentials(p.blob, p.keyVersion, ring, pushSubscriptionContext(tenant, sub, randomUUID())), CredentialCryptoError);
});

// ---------------------------------------------------------------------------
// Webhook HMAC + parsing
// ---------------------------------------------------------------------------
test("webhooks: Shopify base64 HMAC is constant-time verified and fails closed", () => {
  // An id above 2^53 loses precision as a JSON number: the gid string carries the exact value.
  const body = `{"id":820982911946154508,"admin_graphql_api_id":"gid://shopify/Order/820982911946154508","created_at":"2026-01-01T10:00:00Z"}`;
  const sig = signBase64Hmac(SECRET, body);
  const headers = { "x-shopify-hmac-sha256": sig, "x-shopify-topic": "orders/create", "x-shopify-webhook-id": "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043" };
  const ok = parseShopifyWebhook({ secret: SECRET, headers, rawBody: body });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.events[0].eventType, "order.created");
  assert.equal(ok.ok && ok.events[0].eventId, "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043");
  assert.equal(ok.ok && ok.events[0].externalOrderId, "820982911946154508");
  assert.equal(parseShopifyWebhook({ secret: SECRET, headers, rawBody: body + " " }).ok, false);
  // The id header is not signed: a replay under a new id still carries the hash of the signed body.
  const replay = parseShopifyWebhook({ secret: SECRET, headers: { ...headers, "x-shopify-webhook-id": "00000000-0000-4000-8000-000000000001" }, rawBody: body });
  assert.notEqual(replay.ok && replay.events[0].eventId, ok.ok && ok.events[0].eventId);
  assert.equal(ok.ok && ok.events[0].bodyHash, createHash("sha256").update(body).digest("hex"));
  assert.equal(replay.ok && replay.events[0].bodyHash, ok.ok && ok.events[0].bodyHash);
  assert.equal(ok.ok && toIngestPayload(ok.events[0]).body_hash, ok.ok && ok.events[0].bodyHash);
  assert.equal(parseShopifyWebhook({ secret: "", headers, rawBody: body }).ok, false);
  assert.equal(parseShopifyWebhook({ secret: "short", headers, rawBody: body }).ok, false);
  assert.equal(parseShopifyWebhook({ secret: SECRET, headers: { ...headers, "x-shopify-hmac-sha256": undefined }, rawBody: body }).ok, false);
  assert.equal(verifyBase64Hmac(SECRET, body, sig.slice(0, -2) + "A="), false);
  const unsupported = parseShopifyWebhook({ secret: SECRET, headers: { ...headers, "x-shopify-topic": "products/update" }, rawBody: body });
  assert.equal(unsupported.ok ? "ok" : unsupported.code, "unsupported_topic");
});

test("webhooks: WooCommerce signature, unsigned ping, cancelled status mapping", () => {
  const body = JSON.stringify({ id: 4321, status: "cancelled", date_modified_gmt: "2026-01-01T10:00:00" });
  const headers = { "x-wc-webhook-signature": signBase64Hmac(SECRET, body), "x-wc-webhook-topic": "order.updated", "x-wc-webhook-delivery-id": "991" };
  const r = parseWooWebhook({ secret: SECRET, headers, rawBody: body });
  assert.equal(r.ok && r.events[0].eventType, "order.cancelled");
  assert.equal(r.ok && r.events[0].externalOrderId, "4321");
  assert.deepEqual(parseWooWebhook({ secret: SECRET, headers: {}, rawBody: "webhook_id=12" }), { ok: true, events: [] });
  assert.equal(parseWooWebhook({ secret: SECRET, headers: { ...headers, "x-wc-webhook-signature": "x" }, rawBody: body }).ok, false);
});

test("webhooks: Flipkart hex or base64 signature, batch parsing, bad order ids dropped", () => {
  const body = JSON.stringify([
    { eventId: "evt-1", eventType: "shipment_created", attributes: { orderItems: [{ orderId: "OD123456789" }] } },
    { eventId: "evt-2", eventType: "order_cancelled", attributes: { orderId: "OD99'; drop table" } },
  ]);
  const hex = createHmac("sha256", SECRET).update(body).digest("hex");
  assert.equal(verifyFlipkartSignature(SECRET, body, hex), true);
  assert.equal(verifyFlipkartSignature(SECRET, body, signBase64Hmac(SECRET, body)), true);
  assert.equal(verifyFlipkartSignature(SECRET, body + " ", hex), false);
  assert.equal(verifyFlipkartSignature("", body, hex), false);
  const r = parseFlipkartWebhook({ secret: SECRET, headers: { "x-flipkart-signature": hex }, rawBody: body });
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.events[0].eventType, "order.created");
  assert.equal(r.ok && r.events[0].externalOrderId, "OD123456789");
  assert.equal(r.ok && r.events[1].externalOrderId, null);
  const hash = createHash("sha256").update(body).digest("hex");
  assert.deepEqual(r.ok && r.events.map((e) => e.bodyHash), [`${hash}:0`, `${hash}:1`]);
});

test("webhooks: Amazon ORDER_CHANGE (raw SQS body and EventBridge envelope)", () => {
  const n = (type, status) => ({
    NotificationVersion: "1.0",
    NotificationType: "ORDER_CHANGE",
    EventTime: "2026-01-01T10:00:00Z",
    Payload: {
      OrderChangeNotification: {
        SellerId: "A3TH9S8BH6GOGM",
        AmazonOrderId: "903-1671087-0812628",
        OrderChangeType: type,
        OrderChangeTrigger: { TimeOfOrderChange: "2026-01-01T09:59:00Z", ChangeReason: "OrderStatusChange" },
        Summary: { OrderStatus: status, MarketplaceId: "A21TJRUUN4KGV" },
      },
    },
    NotificationMetadata: { NotificationId: "d0e9e693-c3ad-4373-979f-ed4ec98dd746" },
  });
  const unshipped = parseAmazonOrderChange(JSON.stringify(n("OrderStatusChange", "Unshipped")));
  assert.equal(unshipped?.event.eventType, "order.created");
  assert.equal(unshipped?.sellerId, "A3TH9S8BH6GOGM");
  assert.equal(parseAmazonOrderChange(JSON.stringify({ detail: n("OrderStatusChange", "Canceled") }))?.event.eventType, "order.cancelled");
  const buyer = parseAmazonOrderChange(JSON.stringify(n("BuyerRequestedChange", "Unshipped")));
  assert.equal(buyer?.event.kind, "buyer_cancel_request");
  assert.equal(parseAmazonOrderChange(JSON.stringify(n("OrderStatusChange", "Shipped")))?.event.eventType, null);
  assert.equal(parseAmazonOrderChange("{"), null);
  assert.equal(parseAmazonOrderChange(JSON.stringify({ ...n("x", "Unshipped"), NotificationType: "ANY_OFFER_CHANGED" })), null);
});

// ---------------------------------------------------------------------------
// Dedupe keys, roles, deep links, DTO
// ---------------------------------------------------------------------------
test("dedupe: one canonical key per (event, channel, external order) and per-recipient outbox keys", () => {
  assert.equal(notificationDedupeKey({ eventType: "order.created", sourceChannel: "amazon", externalOrderId: "903-1", entityId: randomUUID() }), "order.created:amazon:903-1");
  const id = randomUUID();
  assert.equal(notificationDedupeKey({ eventType: "quote.accepted", entityId: id, suffix: "v2" }), `quote.accepted:${id}:v2`);
  assert.throws(() => notificationDedupeKey({ eventType: "sync.failed" }));
  const nid = "11111111-2222-3333-4444-555555555555";
  assert.equal(outboxKey(nid, "slack"), "nt:11111111222233334444555555555555:slack");
  assert.equal(outboxKey(nid, "sms", { userId: nid }), "nt:11111111222233334444555555555555:sms:11111111222233334444555555555555");
  assert.match(outboxKey(nid, "web_push", { userId: nid, pushSubscriptionId: nid }), /^nt:[0-9a-f]{32}:wp:[0-9a-f]{32}$/);
});

test("roles: warehouse staff never get finance / margin / quote alerts; sales reps only by name", () => {
  for (const e of ["quote.accepted", "quote.revision_requested", "quote.margin_approval_needed", "sync.failed", "ndr.action_needed"]) {
    assert.ok(!eventRoles(e).includes("warehouse_staff"), e);
    assert.ok(!eventRoles(e).includes("sales_rep"), e);
  }
  for (const e of NOTIFICATION_EVENT_TYPES) assert.ok(!eventRoles(e).includes("sales_rep"), e);
  assert.deepEqual(eventRoles("crm.followup_due"), []);
  const rep = { role: "sales_rep", userId: "u1" };
  assert.equal(canSeeNotification(rep, { audienceRoles: ["tenant_admin"], audienceUserIds: ["u1"] }), true);
  assert.equal(canSeeNotification(rep, { audienceRoles: ["tenant_admin"], audienceUserIds: ["u2"] }), false);
  assert.equal(eventSeverity("order.cancelled"), "critical");
});

test("deep links: exact drawer params and the same-origin rule", () => {
  assert.equal(DEEP_LINKS.order("abc"), "/orders?orderId=abc");
  assert.equal(DEEP_LINKS.quotation("abc"), "/quotations?quotationId=abc");
  assert.equal(DEEP_LINKS.ndrCase("abc"), "/logistics/ndr?caseId=abc");
  assert.equal(DEEP_LINKS.crmDeal("abc"), "/crm/deals?deal=abc");
  assert.equal(listLink("order.created", "flipkart"), "/orders?channel=flipkart");
  assert.equal(listLink("order.created", "bad channel"), "/orders");
  assert.equal(listLink("ai.digest_ready"), "/ai/digests");
  for (const good of ["/ai/digests", "/ai/digests?kind=weekly"]) assert.equal(isSafeDeepLink(good), true, good);
  for (const bad of ["//evil.example", "https://evil.example", "javascript:alert(1)", "/orders?x=<script>", "/" + "a".repeat(300)]) {
    assert.equal(isSafeDeepLink(bad), false, bad);
  }
});

test("dto: payload allow-list; amounts hidden from warehouse staff, kept for managers", () => {
  const payload = { channel: "amazon", amount: "1299.0000", currency: "INR", totals: { INR: "5000.0000", USD: "12.5000" }, cost_price: "800", margin_pct: "30", note: "x" };
  const staff = toPayloadDTO(payload, "warehouse_staff");
  assert.deepEqual(staff, { channel: "amazon" });
  const admin = toPayloadDTO(payload, "tenant_admin");
  assert.equal(admin.amount, "1299.0000");
  assert.deepEqual(admin.totals, [{ currency: "INR", amount: "5000.0000" }, { currency: "USD", amount: "12.5000" }]);
  assert.ok(!("cost_price" in admin) && !("margin_pct" in admin) && !("note" in admin));
  assert.equal(canSeeAlertMoney("warehouse_staff"), false);
  const row = { id: randomUUID(), seq: "42", event_type: "order.created", severity: "info", title: "t", body: null, deep_link: "//evil", source_channel: null, external_order_id: null, entity_type: null, entity_id: null, is_batch: false, batch_count: null, batch_window_end: null, created_at: "2026-01-01T00:00:00.000Z", read: false, payload: {} };
  const dto = toNotificationDTO(row, "viewer");
  assert.equal(dto?.seq, 42);
  assert.equal(dto?.deepLink, null);
  assert.equal(toNotificationDTO({ ...row, event_type: "stock.low" }, "viewer"), null);
});

// ---------------------------------------------------------------------------
// Adapters: sandbox, fail-closed live, outbound formatting
// ---------------------------------------------------------------------------
const message = buildOutboundMessage(
  { notification_id: randomUUID(), event_type: "order.created", severity: "warning", title: "New order\n<@channel> 1", body: "b", deep_link: "/orders?orderId=1", batch_count: null },
  "https://app.example.com"
);

function input(over = {}) {
  return {
    channel: "slack", provider: "slack_webhook", sandbox: false, message,
    recipient: { userId: null, email: null, phone: null }, target: {}, secrets: { webhook_url: "https://hooks.slack.com/services/T0/B0/abcdefghij" },
    push: null, signal: new AbortController().signal, ...over,
  };
}

test("adapters: sandbox simulates every channel; live is closed unless the switch is on", async () => {
  const sbx = await resolveNotificationAdapter("whatsapp", { sandbox: true, liveEnabled: false }).send(input({ channel: "whatsapp", provider: "whatsapp_cloud", sandbox: true, secrets: null, recipient: { userId: "u", email: null, phone: "+919876543210" } }));
  assert.equal(sbx.ok && sbx.sandbox, true);
  const noPhone = await resolveNotificationAdapter("sms", { sandbox: true, liveEnabled: false }).send(input({ channel: "sms", provider: "twilio", sandbox: true, secrets: null }));
  assert.equal(noPhone.ok ? "ok" : noPhone.errorCode, "recipient_unreachable");
  const closed = await resolveNotificationAdapter("slack", { sandbox: false, liveEnabled: false }).send(input());
  assert.deepEqual(closed, { ok: false, retryable: false, errorCode: "notification_live_not_enabled" });
});

test("adapters: live Slack re-checks SSRF, uses redirect:error, maps status codes", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response("ok", { status: 200 });
  };
  const live = createLiveAdapter("slack", fetchImpl);
  const sent = await live.send(input());
  assert.equal(sent.ok, true);
  assert.equal(calls[0].init.redirect, "error");
  const tampered = await live.send(input({ secrets: { webhook_url: "https://169.254.169.254/latest/meta-data" } }));
  assert.equal(tampered.ok ? "ok" : tampered.errorCode, "url_rejected");
  assert.equal(calls.length, 1);
  assert.equal(classifyHttpStatus(401).ok ? "" : classifyHttpStatus(401).errorCode, "credentials_rejected");
  const gone = classifyHttpStatus(410, "webhook_gone");
  assert.equal(gone.ok ? "" : gone.errorCode, "webhook_gone");
  const busy = classifyHttpStatus(503);
  assert.equal(!busy.ok && busy.retryable, true);
  const net = await createLiveAdapter("telegram", async () => { throw new TypeError("fetch failed"); })
    .send(input({ channel: "telegram", provider: "telegram_bot", target: { chat_id: "123" }, secrets: { bot_token: "123456789:" + "A".repeat(35) } }));
  assert.equal(!net.ok && net.retryable && net.errorCode, "network_error");
});

test("format: control characters stripped, Slack markup escaped, no amounts in outbound text", () => {
  assert.equal(plainText("a\u0000b\nc\u001b[31m", 50), "a b c [31m");
  assert.ok(message);
  assert.ok(!slackPayload(message).text.includes("<@channel>"));
  assert.ok(slackPayload(message).text.includes("&lt;@channel&gt;"));
  assert.ok(renderText(message).includes("https://app.example.com/orders?orderId=1"));
  assert.equal(buildOutboundMessage({ notification_id: randomUUID(), event_type: "order.created", severity: "info", title: "x", deep_link: "//evil" }, "https://a.example")?.url, null);
  assert.equal(buildOutboundMessage({ event_type: "order.created" }, "https://a.example"), null);
});

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------
test("schemas: quiet hours, surge bounds, channel modes, preferences, simulator", () => {
  assert.equal(settingsSchema.safeParse({ quietHoursEnabled: true, quietStart: "22:00", quietEnd: "22:00", quietAllowCritical: true, surgeEnabled: true, surgeThreshold: 5, surgeWindowSeconds: 300 }).success, false);
  assert.equal(settingsSchema.safeParse({ quietHoursEnabled: true, quietStart: "22:00", quietEnd: "07:00", quietAllowCritical: true, surgeEnabled: true, surgeThreshold: 1, surgeWindowSeconds: 300 }).success, false);
  assert.equal(settingsSchema.safeParse({ quietHoursEnabled: true, quietStart: "22:00", quietEnd: "07:00", quietAllowCritical: true, surgeEnabled: true, surgeThreshold: 5, surgeWindowSeconds: 300 }).success, true);
  assert.equal(channelSaveSchema.safeParse({ channel: "slack", provider: "twilio", mode: "live", secrets: {} }).success, false);
  assert.equal(channelSaveSchema.safeParse({ channel: "slack", provider: "slack_webhook", mode: "sandbox", secrets: { webhook_url: "x" } }).success, false);
  assert.equal(channelSaveSchema.safeParse({ channel: "slack", provider: "slack_webhook", mode: "live" }).success, false);
  assert.equal(channelSaveSchema.safeParse({ channel: "slack", provider: "slack_webhook", mode: "sandbox", tenantId: randomUUID() }).success, false);
  assert.equal(preferencesSchema.safeParse({ mutedChannels: { "order.created": ["email", "email"] }, chimeEnabled: true, toastEnabled: true, phoneE164: null }).success, false);
  assert.equal(preferencesSchema.safeParse({ mutedChannels: { "stock.low": ["email"] }, chimeEnabled: true, toastEnabled: true, phoneE164: null }).success, false);
  assert.equal(preferencesSchema.safeParse({ mutedChannels: {}, chimeEnabled: true, toastEnabled: true, phoneE164: "9876543210" }).success, false);
  assert.equal(simulateSchema.safeParse({ scenario: "order_burst" }).success, false);
  assert.equal(simulateSchema.safeParse({ scenario: "order_burst", count: 31 }).success, false);
  assert.equal(simulateSchema.safeParse({ scenario: "order_burst", count: 8 }).success, true);
});
