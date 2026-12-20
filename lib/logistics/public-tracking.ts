import "server-only";

import { clientFingerprint } from "@/lib/audit/anon-limiter";
import { createRateLimiter } from "@/lib/crm/rate-limit";
import { withPublicLinkDb } from "@/lib/db";
import { signBrandingUrl } from "@/lib/supabase/storage";

import { isTrackingLinkShape, toPublicTracking, type PublicTrackingDto } from "./tracking-dto";

/**
 * Anonymous buyer tracking. The database role behind it (audit_writer) can execute
 * app.public_tracking_get and read no table. AWBs are guessable, so the answer never identifies the
 * buyer, and unknown / revoked / expired numbers all look the same.
 */
const readsPerClient = createRateLimiter({ max: 30 });
// Keyed by shipment too, so a forged client address does not help against one AWB.
const readsPerLink = createRateLimiter({ max: 120 });

export type PublicTrackingResult =
  | { ok: true; tracking: PublicTrackingDto; timeZone: string }
  | { ok: false; reason: "unavailable" | "rate_limited" };

export async function getPublicTracking(tenantSlug: string, awb: string): Promise<PublicTrackingResult> {
  // Counted before the shape check, so probing with malformed numbers is limited as well.
  if (!readsPerClient.take(await clientFingerprint())) return { ok: false, reason: "rate_limited" };
  if (!isTrackingLinkShape(tenantSlug, awb)) return { ok: false, reason: "unavailable" };
  if (!readsPerLink.take(`${tenantSlug}/${awb}`)) return { ok: false, reason: "rate_limited" };
  const payload = await withPublicLinkDb(async (tx) => {
    const rows = await tx<{ tracking: unknown }[]>`select app.public_tracking_get(${tenantSlug}, ${awb}) as tracking`;
    return rows[0]?.tracking ?? null;
  });
  if (!payload) return { ok: false, reason: "unavailable" };
  const { tracking, server } = toPublicTracking(payload);
  const logoUrl = await signBrandingUrl(server.tenantId, server.logoPath);
  return { ok: true, timeZone: server.timeZone, tracking: { ...tracking, seller: { ...tracking.seller, logoUrl } } };
}
