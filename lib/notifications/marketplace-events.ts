/**
 * Marketplace order notifications -> normalized events (pure).
 *
 *  - Shopify:      X-Shopify-Hmac-Sha256 = base64(HMAC-SHA256(secret, raw body)); topic header
 *                  X-Shopify-Topic; event id X-Shopify-Webhook-Id.
 *  - WooCommerce:  X-WC-Webhook-Signature = base64(HMAC-SHA256(secret, raw body)); topic
 *                  X-WC-Webhook-Topic; event id X-WC-Webhook-Delivery-ID.
 *  - Flipkart:     X-Flipkart-Signature = HMAC-SHA256(secret, raw body), base64 or hex.
 *                  KNOWN BOUNDARY: header / payload field names must be verified against the live
 *                  Seller API v3 notification docs (docs/carry-forward.md).
 *  - Amazon:       SP-API ORDER_CHANGE notifications delivered through SQS (the relay is
 *                  authenticated by the worker secret, not by a per-message signature).
 *
 * Every comparison is constant-time and every verifier fails closed on a missing / short secret.
 * The event id and topic travel in headers the signature does not cover, so signed deliveries also
 * carry the hash of the signed body as a second dedupe key.
 *
 * Events never trigger writes by themselves: ingestion dedupes by event id and body, raises the alert and
 * queues an order poll (the polled order stays the source of truth).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

export const MAX_MARKETPLACE_WEBHOOK_BYTES = 512 * 1024;
const MIN_SECRET_LENGTH = 32;

export type MarketplaceEventType = "order.created" | "order.cancelled" | "return.created";

export type NormalizedMarketplaceEvent = {
  eventId: string;
  topic: string;
  eventType: MarketplaceEventType | null;
  externalOrderId: string | null;
  occurredAt: string | null;
  /** Signed channels only: SHA-256 of the raw body, plus the position for a batch. */
  bodyHash?: string;
  kind?: "buyer_cancel_request";
};

export type ParseResult =
  | { ok: true; events: NormalizedMarketplaceEvent[] }
  | { ok: false; code: "signature_invalid" | "payload_invalid" | "unsupported_topic" };

const EVENT_ID = /^[A-Za-z0-9_.:-]{1,120}$/;
const ORDER_ID = /^[A-Za-z0-9._-]{1,80}$/;

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  return headers[name.toLowerCase()] ?? headers[name];
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  // Hash both sides so length differences do not short-circuit the comparison.
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

/** base64(HMAC-SHA256) as used by Shopify and WooCommerce. */
export function verifyBase64Hmac(secret: string, rawBody: string, signature: string | undefined): boolean {
  if (!secret || secret.length < MIN_SECRET_LENGTH || !signature || !/^[A-Za-z0-9+/]{43}=$/.test(signature.trim())) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  return safeEqual(expected, Buffer.from(signature.trim(), "base64"));
}

/** Flipkart: the same MAC, accepted as base64 or lowercase hex. */
export function verifyFlipkartSignature(secret: string, rawBody: string, signature: string | undefined): boolean {
  if (!secret || secret.length < MIN_SECRET_LENGTH || !signature) return false;
  const value = signature.trim();
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  if (/^[0-9a-f]{64}$/.test(value)) return safeEqual(expected, Buffer.from(value, "hex"));
  if (/^[A-Za-z0-9+/]{43}=$/.test(value)) return safeEqual(expected, Buffer.from(value, "base64"));
  return false;
}

export function signBase64Hmac(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
}

function bodyHash(rawBody: string): string {
  return createHash("sha256").update(rawBody, "utf8").digest("hex");
}

/** Event id for deliveries without a usable one. */
function bodyEventId(rawBody: string): string {
  return `sha:${bodyHash(rawBody).slice(0, 48)}`;
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    // Malformed body: reported as payload_invalid by the caller.
    return undefined;
  }
}

function eventIdOr(candidate: string | undefined, rawBody: string): string {
  return candidate && EVENT_ID.test(candidate) ? candidate : bodyEventId(rawBody);
}

function orderIdOf(value: unknown): string | null {
  const s = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value.trim() : "";
  return ORDER_ID.test(s) ? s : null;
}

// ---------------------------------------------------------------------------
// Shopify
// ---------------------------------------------------------------------------
const SHOPIFY_TOPICS: Record<string, MarketplaceEventType> = {
  "orders/create": "order.created",
  "orders/cancelled": "order.cancelled",
  "returns/request": "return.created",
};

export function parseShopifyWebhook(input: { secret: string; headers: Record<string, string | undefined>; rawBody: string }): ParseResult {
  if (!verifyBase64Hmac(input.secret, input.rawBody, header(input.headers, "x-shopify-hmac-sha256"))) {
    return { ok: false, code: "signature_invalid" };
  }
  const topic = header(input.headers, "x-shopify-topic")?.trim() ?? "";
  const eventType = SHOPIFY_TOPICS[topic];
  if (!eventType) return { ok: false, code: "unsupported_topic" };
  const body = z
    .object({ id: z.union([z.number(), z.string()]).optional(), order_id: z.union([z.number(), z.string()]).optional(),
              admin_graphql_api_id: z.string().max(100).optional(),
              created_at: z.string().optional(), cancelled_at: z.string().nullish() })
    .passthrough()
    .safeParse(parseJson(input.rawBody));
  if (!body.success) return { ok: false, code: "payload_invalid" };
  // Shopify ids can exceed 2^53 once parsed as JSON numbers: prefer the exact GraphQL gid string.
  const gid = typeof body.data.admin_graphql_api_id === "string" ? /^gid:\/\/shopify\/Order\/(\d{1,20})$/.exec(body.data.admin_graphql_api_id)?.[1] : undefined;
  const orderId = orderIdOf(eventType === "return.created" ? body.data.order_id : gid ?? body.data.id);
  if (!orderId) return { ok: false, code: "payload_invalid" };
  return {
    ok: true,
    events: [{
      eventId: eventIdOr(header(input.headers, "x-shopify-webhook-id") ?? header(input.headers, "x-shopify-event-id"), input.rawBody),
      topic,
      eventType,
      externalOrderId: orderId,
      occurredAt: isoOrNull(body.data.cancelled_at ?? body.data.created_at),
      bodyHash: bodyHash(input.rawBody),
    }],
  };
}

// ---------------------------------------------------------------------------
// WooCommerce
// ---------------------------------------------------------------------------
export function parseWooWebhook(input: { secret: string; headers: Record<string, string | undefined>; rawBody: string }): ParseResult {
  const topic = header(input.headers, "x-wc-webhook-topic")?.trim() ?? "";
  // Woo sends an unsigned "webhook_id=N" ping when the hook is created: acknowledge, ingest nothing.
  if (!topic && /^webhook_id=\d{1,12}$/.test(input.rawBody.trim())) return { ok: true, events: [] };
  if (!verifyBase64Hmac(input.secret, input.rawBody, header(input.headers, "x-wc-webhook-signature"))) {
    return { ok: false, code: "signature_invalid" };
  }
  if (topic !== "order.created" && topic !== "order.updated") return { ok: false, code: "unsupported_topic" };
  const body = z
    .object({ id: z.union([z.number(), z.string()]), status: z.string().max(40).optional(), date_modified_gmt: z.string().optional() })
    .passthrough()
    .safeParse(parseJson(input.rawBody));
  if (!body.success) return { ok: false, code: "payload_invalid" };
  const orderId = orderIdOf(body.data.id);
  if (!orderId) return { ok: false, code: "payload_invalid" };
  const eventType: MarketplaceEventType | null =
    topic === "order.created" ? "order.created"
      : body.data.status === "cancelled" ? "order.cancelled"
        : body.data.status === "refunded" ? "return.created"
          : null;
  return {
    ok: true,
    events: [{
      eventId: eventIdOr(header(input.headers, "x-wc-webhook-delivery-id"), input.rawBody),
      topic,
      eventType,
      externalOrderId: orderId,
      occurredAt: isoOrNull(body.data.date_modified_gmt ? `${body.data.date_modified_gmt}Z` : undefined),
      bodyHash: bodyHash(input.rawBody),
    }],
  };
}

// ---------------------------------------------------------------------------
// Flipkart (Order Management Notifications)
// ---------------------------------------------------------------------------
const FLIPKART_EVENTS: Record<string, MarketplaceEventType> = {
  shipment_created: "order.created",
  shipment_cancelled: "order.cancelled",
  order_cancelled: "order.cancelled",
  return_created: "return.created",
};

const flipkartEvent = z
  .object({
    eventId: z.string().optional(),
    notificationId: z.string().optional(),
    eventType: z.string().max(60),
    timestamp: z.string().optional(),
    attributes: z
      .object({
        orderId: z.string().optional(),
        shipmentId: z.string().optional(),
        orderItems: z.array(z.object({ orderId: z.string().optional() }).passthrough()).max(200).optional(),
      })
      .passthrough()
      .optional(),
    orderId: z.string().optional(),
  })
  .passthrough();

export function parseFlipkartWebhook(input: { secret: string; headers: Record<string, string | undefined>; rawBody: string }): ParseResult {
  if (!verifyFlipkartSignature(input.secret, input.rawBody, header(input.headers, "x-flipkart-signature"))) {
    return { ok: false, code: "signature_invalid" };
  }
  const json = parseJson(input.rawBody);
  const list = z.union([z.array(flipkartEvent).min(1).max(100), flipkartEvent.transform((e) => [e])]).safeParse(json);
  if (!list.success) return { ok: false, code: "payload_invalid" };
  const events: NormalizedMarketplaceEvent[] = [];
  for (const [i, e] of list.data.entries()) {
    const key = e.eventType.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const orderId = orderIdOf(e.attributes?.orderId ?? e.orderId ?? e.attributes?.orderItems?.[0]?.orderId);
    const id = e.eventId ?? e.notificationId;
    events.push({
      eventId: id && EVENT_ID.test(id) ? id : `${bodyEventId(input.rawBody)}:${i}`,
      topic: key.slice(0, 80),
      eventType: FLIPKART_EVENTS[key] ?? null,
      externalOrderId: orderId,
      occurredAt: isoOrNull(e.timestamp),
      bodyHash: `${bodyHash(input.rawBody)}:${i}`,
    });
  }
  return { ok: true, events };
}

// ---------------------------------------------------------------------------
// Amazon SP-API ORDER_CHANGE (SQS / EventBridge)
// ---------------------------------------------------------------------------
const amazonOrderChange = z.object({
  NotificationType: z.literal("ORDER_CHANGE"),
  EventTime: z.string().optional(),
  Payload: z.object({
    OrderChangeNotification: z
      .object({
        SellerId: z.string().regex(/^[A-Z0-9]{8,20}$/),
        AmazonOrderId: z.string().regex(/^\d{3}-\d{7}-\d{7}$/),
        OrderChangeType: z.string().max(60),
        OrderChangeTrigger: z.object({ ChangeReason: z.string().max(80).optional(), TimeOfOrderChange: z.string().optional() }).partial().optional(),
        Summary: z.object({ OrderStatus: z.string().max(40).optional(), MarketplaceId: z.string().max(40).optional() }).partial().optional(),
      })
      .passthrough(),
  }),
  NotificationMetadata: z.object({ NotificationId: z.string().regex(EVENT_ID) }).passthrough(),
});

export type AmazonOrderChange = { sellerId: string; event: NormalizedMarketplaceEvent };

/** Parses one SQS message body (raw notification JSON, or an EventBridge envelope with `detail`). */
export function parseAmazonOrderChange(messageBody: string): AmazonOrderChange | null {
  const json = parseJson(messageBody);
  const candidate = json && typeof json === "object" && "detail" in json ? (json as { detail: unknown }).detail : json;
  const parsed = amazonOrderChange.safeParse(candidate);
  if (!parsed.success) return null;
  const n = parsed.data.Payload.OrderChangeNotification;
  const status = n.Summary?.OrderStatus;
  let eventType: MarketplaceEventType | null = null;
  let kind: NormalizedMarketplaceEvent["kind"];
  if (n.OrderChangeType === "BuyerRequestedChange") {
    eventType = "order.cancelled";
    kind = "buyer_cancel_request";
  } else if (status === "Unshipped") {
    eventType = "order.created";
  } else if (status === "Canceled") {
    eventType = "order.cancelled";
  }
  return {
    sellerId: n.SellerId,
    event: {
      eventId: parsed.data.NotificationMetadata.NotificationId,
      topic: `ORDER_CHANGE ${n.OrderChangeType}`.slice(0, 80).replace(/[^A-Za-z0-9_./ -]/g, "_"),
      eventType,
      externalOrderId: n.AmazonOrderId,
      occurredAt: isoOrNull(n.OrderChangeTrigger?.TimeOfOrderChange ?? parsed.data.EventTime),
      ...(kind ? { kind } : {}),
    },
  };
}

function isoOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Wire shape for app.marketplace_event_ingest (snake_case, validated again in SQL). */
export function toIngestPayload(e: NormalizedMarketplaceEvent): Record<string, string | null> {
  return {
    event_id: e.eventId,
    topic: e.topic,
    event_type: e.eventType,
    external_order_id: e.externalOrderId,
    occurred_at: e.occurredAt,
    body_hash: e.bodyHash ?? null,
  };
}
