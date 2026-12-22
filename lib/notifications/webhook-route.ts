import "server-only";

import { NextResponse } from "next/server";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logNonSessionAction } from "@/lib/audit/log-action";
import { createRateLimiter } from "@/lib/crm/rate-limit";

/** Shared plumbing for the inbound marketplace order-notification routes. */
export const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
export const reply = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });

// Only refused deliveries count: a busy marketplace with valid signatures is never throttled here.
const failuresPerClient = createRateLimiter({ max: 60 });

/** Refused delivery: one coalesced audit row per client + connection per window, then a bare 401. */
export async function refuseDelivery(source: string, connectionRef: string, tenantId: string | null, reason: string): Promise<Response> {
  const client = await clientFingerprint();
  if (!failuresPerClient.take(client)) return reply(429, { error: "rate_limited" });
  const suppressed = admitAnonymousAudit(`${source}:${client}:${connectionRef}`);
  if (suppressed !== null) {
    await logNonSessionAction({
      actorType: "webhook",
      action: AUDIT_ACTIONS.webhookReceived,
      entityType: "channel_connection",
      entityId: connectionRef,
      tenantId,
      summary: "Refused marketplace notification delivery",
      status: "denied",
      metadata: { reason, source, client_ref: client, suppressed_repeats: suppressed },
    });
  }
  return reply(401, { error: "unauthorized" });
}

/** Reads at most `limit` bytes, whatever content-length claims; null when larger. */
export async function readBoundedBody(request: Request, limit: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
