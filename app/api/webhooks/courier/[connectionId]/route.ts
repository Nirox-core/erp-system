import { NextResponse } from "next/server";
import { z } from "zod";

import { createCourierAdapter } from "@/adapters/courier";
import { isCourierProvider } from "@/adapters/courier/registry";
import { COURIER_PROFILES, COURIER_REGIONS } from "@/adapters/courier/types";
import { MAX_WEBHOOK_BYTES } from "@/adapters/courier/webhook";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logNonSessionAction } from "@/lib/audit/log-action";
import { createRateLimiter } from "@/lib/crm/rate-limit";
import { CredentialCryptoError } from "@/lib/crypto/aead";
import { ingestCourierWebhook, loadCourierWebhookTarget, SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { isLiveCourierEnabled, openWebhookSecret } from "@/lib/logistics/credentials";
import { CredentialKeyUnavailableError } from "@/lib/marketplace/credentials";
import { eventPayload } from "@/lib/sync/courier-worker";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const reply = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });
// Only failed deliveries count: a busy carrier with a valid signature is never throttled here.
const failuresPerClient = createRateLimiter({ max: 60 });

/** Refused delivery: one audit row per client + connection per minute, then a bare 401. */
async function refuse(connectionId: string, tenantId: string | null, reason: string): Promise<Response> {
  const client = await clientFingerprint();
  if (!failuresPerClient.take(client)) return reply(429, { error: "rate_limited" });
  const suppressed = admitAnonymousAudit(`courier-webhook:${client}:${connectionId}`);
  if (suppressed !== null) {
    await logNonSessionAction({
      actorType: "webhook",
      action: AUDIT_ACTIONS.webhookReceived,
      entityType: "courier_connection",
      entityId: connectionId,
      tenantId,
      summary: "Refused courier webhook delivery",
      status: "denied",
      metadata: { reason, client_ref: client, suppressed_repeats: suppressed },
    });
  }
  return reply(401, { error: "unauthorized" });
}

/** Reads at most MAX_WEBHOOK_BYTES, whatever content-length claims. */
async function readBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_WEBHOOK_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Carrier tracking webhook. The tenant comes from the connection row, never from the payload. Fails
 * closed: unknown connection, no stored secret, wrong signature and a stale timestamp all answer the
 * same 401. Events are idempotent, so the carrier may retry any delivery.
 */
export async function POST(request: Request, ctx: { params: Promise<{ connectionId: string }> }): Promise<Response> {
  const { connectionId } = await ctx.params;
  if (!z.string().uuid().safeParse(connectionId).success) return reply(404, { error: "not_found" });
  const rawBody = await readBody(request);
  if (rawBody === null) return reply(413, { error: "too_large" });
  try {
    const target = await loadCourierWebhookTarget(connectionId);
    if (!target) return await refuse(connectionId, null, "unknown_connection");
    if (!target.ciphertext || target.key_version === null) return await refuse(connectionId, target.tenant_id, "secret_missing");
    const profile = z.enum(COURIER_PROFILES).parse(target.profile);
    const region = z.enum(COURIER_REGIONS).parse(target.region);
    if (!isCourierProvider(target.provider)) throw new Error("Unknown courier provider");

    const adapter = createCourierAdapter(
      { provider: target.provider, profile, region, connectionId, sandbox: target.sandbox },
      { enabled: isLiveCourierEnabled(), auth: null }
    );
    const result = await adapter.handleTrackingWebhook({
      headers: Object.fromEntries(request.headers),
      rawBody,
      secret: openWebhookSecret(target.tenant_id, connectionId, { ciphertext: target.ciphertext, keyVersion: target.key_version }),
    });
    if (!result.ok) {
      if (result.error.code === "signature_invalid") return await refuse(connectionId, target.tenant_id, "signature_invalid");
      if (result.error.code === "payload_invalid") return reply(400, { error: "invalid_input" });
      return reply(503, { error: result.error.code });
    }
    return reply(200, await ingestCourierWebhook(connectionId, result.data.map(eventPayload)));
  } catch (err) {
    if (err instanceof SyncWorkerNotConfiguredError || err instanceof CredentialKeyUnavailableError) {
      console.error(`[courier-webhook] not configured: ${err.name}`);
      return reply(503, { error: "not_configured" });
    }
    // 500 makes the carrier retry; nothing from the payload or the driver error is echoed.
    const reason = err instanceof CredentialCryptoError ? err.code : err instanceof Error ? err.name : typeof err;
    console.error(`[courier-webhook] connection ${connectionId} failed: ${reason}`);
    return reply(500, { error: "unexpected" });
  }
}
