import { z } from "zod";

import { CredentialCryptoError } from "@/lib/crypto/aead";
import { ingestMarketplaceEvents, loadMarketplaceWebhookTarget, SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { CredentialKeyUnavailableError } from "@/lib/marketplace/credentials";
import { openMarketplaceWebhookSecret } from "@/lib/notifications/credentials";
import {
  MAX_MARKETPLACE_WEBHOOK_BYTES,
  parseFlipkartWebhook,
  parseShopifyWebhook,
  parseWooWebhook,
  toIngestPayload,
  type ParseResult,
} from "@/lib/notifications/marketplace-events";
import { readBoundedBody, refuseDelivery, reply } from "@/lib/notifications/webhook-route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CHANNELS = ["flipkart", "shopify", "woocommerce"] as const;
type WebhookChannel = (typeof CHANNELS)[number];

const PARSERS: Record<WebhookChannel, (input: { secret: string; headers: Record<string, string | undefined>; rawBody: string }) => ParseResult> = {
  flipkart: parseFlipkartWebhook,
  shopify: parseShopifyWebhook,
  woocommerce: parseWooWebhook,
};

/**
 * Signed marketplace order notifications (Flipkart Order Notifications, Shopify / WooCommerce
 * webhooks). The tenant comes from the connection row, never from the payload or URL. Fails
 * closed: unknown connection, channel mismatch, no stored secret and a bad signature all answer
 * the same 401 (coalesced audit). Accepted events are deduped by event id, raise the alert and
 * queue an order poll; polling (Phase 5A schedule) remains the fallback when webhooks stop.
 */
export async function POST(request: Request, ctx: { params: Promise<{ channel: string; connectionId: string }> }): Promise<Response> {
  const { channel, connectionId } = await ctx.params;
  const ch = z.enum(CHANNELS).safeParse(channel);
  if (!ch.success || !z.string().uuid().safeParse(connectionId).success) return reply(404, { error: "not_found" });
  const rawBody = await readBoundedBody(request, MAX_MARKETPLACE_WEBHOOK_BYTES);
  if (rawBody === null) return reply(413, { error: "too_large" });
  try {
    const target = await loadMarketplaceWebhookTarget(connectionId);
    if (!target) return await refuseDelivery("marketplace-webhook", connectionId, null, "unknown_connection");
    if (target.channel !== ch.data) return await refuseDelivery("marketplace-webhook", connectionId, target.tenant_id, "channel_mismatch");
    if (!target.ciphertext || target.key_version === null) return await refuseDelivery("marketplace-webhook", connectionId, target.tenant_id, "secret_missing");

    const secret = openMarketplaceWebhookSecret(
      { tenantId: target.tenant_id, connectionId, channel: target.channel },
      { ciphertext: target.ciphertext, keyVersion: target.key_version }
    );
    const result = PARSERS[ch.data]({ secret, headers: Object.fromEntries(request.headers), rawBody });
    if (!result.ok) {
      if (result.code === "signature_invalid") return await refuseDelivery("marketplace-webhook", connectionId, target.tenant_id, "signature_invalid");
      // Signed but not an order topic we alert on: acknowledge so the sender does not retry.
      if (result.code === "unsupported_topic") return reply(200, { received: 0, ignored: true });
      return reply(400, { error: "invalid_input" });
    }
    if (result.events.length === 0) return reply(200, { received: 0 });
    return reply(200, await ingestMarketplaceEvents(connectionId, result.events.map(toIngestPayload)));
  } catch (err) {
    if (err instanceof SyncWorkerNotConfiguredError || err instanceof CredentialKeyUnavailableError) {
      console.error(`[marketplace-webhook] not configured: ${err.name}`);
      return reply(503, { error: "not_configured" });
    }
    // 500 makes the sender retry (idempotent by event id); nothing from the payload is echoed.
    const reason = err instanceof CredentialCryptoError ? err.code : err instanceof Error ? err.name : typeof err;
    console.error(`[marketplace-webhook] ${ch.data} connection ${connectionId} failed: ${reason}`);
    return reply(500, { error: "unexpected" });
  }
}
