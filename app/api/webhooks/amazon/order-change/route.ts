import { createHash, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { ingestMarketplaceEvents, marketplaceConnectionForSeller, SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { parseAmazonOrderChange, toIngestPayload } from "@/lib/notifications/marketplace-events";
import { readBoundedBody, refuseDelivery, reply } from "@/lib/notifications/webhook-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Amazon SP-API ORDER_CHANGE consumer contract. A relay (Lambda / worker polling the SQS queue the
 * SP-API notification destination writes to, or an EventBridge API destination) POSTs batches here:
 *
 *   POST /api/webhooks/amazon/order-change
 *   Authorization: Bearer $MARKETPLACE_RELAY_SECRET          (>= 32 chars; fail-closed when unset)
 *   { "messages": [ { "messageId": "<SQS MessageId>", "body": "<raw notification JSON>" } ] }  (1-10)
 *
 * Each body is parsed (Unshipped -> order.created, Canceled -> order.cancelled,
 * BuyerRequestedChange -> order.cancelled with kind=buyer_cancel_request), routed by SellerId to
 * the single live Amazon connection that owns it, deduped by NotificationId, and queues an order
 * poll. The response lists a per-message status so the relay deletes only what was handled
 * (`ingested` / `duplicate` / `ignored` / `unroutable` / `invalid`); a 5xx means "retry the batch".
 * Polling (app.sync_schedule_order_polls) stays the fallback when the queue is silent.
 */
const MAX_BYTES = 10 * 300 * 1024;
const batchSchema = z
  .object({
    messages: z.array(z.object({ messageId: z.string().min(1).max(100), body: z.string().min(2).max(256 * 1024) }).strict()).min(1).max(10),
  })
  .strict();

type MessageStatus = "ingested" | "duplicate" | "ignored" | "unroutable" | "invalid";

function relaySecretMatches(header: string | null): boolean {
  const secret = process.env.MARKETPLACE_RELAY_SECRET;
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const a = createHash("sha256").update(header.slice(7)).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

export async function POST(request: Request): Promise<Response> {
  if (!process.env.MARKETPLACE_RELAY_SECRET || process.env.MARKETPLACE_RELAY_SECRET.length < 32) {
    console.error("[amazon-order-change] MARKETPLACE_RELAY_SECRET missing or shorter than 32 characters");
    return reply(503, { error: "not_configured" });
  }
  if (!relaySecretMatches(request.headers.get("authorization"))) {
    return refuseDelivery("amazon-order-change", "amazon-relay", null, "relay_secret_invalid");
  }
  const raw = await readBoundedBody(request, MAX_BYTES);
  if (raw === null) return reply(413, { error: "too_large" });
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return reply(400, { error: "invalid_input" });
  }
  const batch = batchSchema.safeParse(json);
  if (!batch.success) return reply(400, { error: "invalid_input" });

  const results: { messageId: string; status: MessageStatus }[] = [];
  try {
    const sellerConnection = new Map<string, string | null>();
    for (const m of batch.data.messages) {
      const parsed = parseAmazonOrderChange(m.body);
      if (!parsed) {
        results.push({ messageId: m.messageId, status: "invalid" });
        continue;
      }
      if (!sellerConnection.has(parsed.sellerId)) {
        sellerConnection.set(parsed.sellerId, await marketplaceConnectionForSeller("amazon", parsed.sellerId));
      }
      const connectionId = sellerConnection.get(parsed.sellerId);
      if (!connectionId) {
        results.push({ messageId: m.messageId, status: "unroutable" });
        continue;
      }
      // Other ORDER_CHANGE states (Shipped, PartiallyShipped ...) raise no alert but are still deduped + polled.
      const counts = await ingestMarketplaceEvents(connectionId, [toIngestPayload(parsed.event)]);
      const fresh: MessageStatus = parsed.event.eventType ? "ingested" : "ignored";
      results.push({ messageId: m.messageId, status: counts.new > 0 ? fresh : "duplicate" });
    }
    return reply(200, { results });
  } catch (err) {
    if (err instanceof SyncWorkerNotConfiguredError) {
      console.error("[amazon-order-change] sync worker database role not configured");
      return reply(503, { error: "not_configured" });
    }
    console.error("[amazon-order-change] batch failed", err instanceof Error ? err.name : typeof err);
    return reply(500, { error: "unexpected", processed: results });
  }
}
