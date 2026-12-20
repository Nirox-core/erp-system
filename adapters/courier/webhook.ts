/**
 * Tracking webhook verification and parsing (pure).
 *
 * Signature header: `x-omschannel-signature: t=<unix seconds>,v1=<hex HMAC-SHA256("<t>.<raw body>")>`.
 * The timestamp is signed and must be within five minutes, so a captured delivery cannot be replayed
 * later; inside the window the event dedupe key makes a replay a no-op.
 *
 * KNOWN BOUNDARY: each carrier's native signature / payload is mapped together with its live
 * transport. Until then every connection accepts this one signed format (sandbox, or a relay).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { CARRIER_STATUSES, courierFailure, type CourierResult, type CourierWebhook, type TrackingEvent } from "./types.ts";

export const WEBHOOK_SIGNATURE_HEADER = "x-omschannel-signature";
export const MAX_WEBHOOK_BYTES = 256 * 1024;
const TOLERANCE_SECONDS = 300;
const MIN_SECRET_LENGTH = 32;

export function signWebhook(secret: string, rawBody: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** False for a missing / short secret, malformed header, stale timestamp or wrong MAC. */
export function verifyWebhookSignature(input: { secret: string; header: string | undefined; rawBody: string; now?: number }): boolean {
  if (!input.secret || input.secret.length < MIN_SECRET_LENGTH || !input.header) return false;
  const m = /^t=(\d{10}),v1=([0-9a-f]{64})$/.exec(input.header.trim());
  if (!m) return false;
  const age = Math.abs(Math.floor((input.now ?? Date.now()) / 1000) - Number(m[1]));
  const expected = createHmac("sha256", input.secret).update(`${m[1]}.${input.rawBody}`, "utf8").digest();
  // Compared before the age check is applied, so timing does not depend on which part failed.
  const matches = timingSafeEqual(expected, Buffer.from(m[2], "hex"));
  return matches && age <= TOLERANCE_SECONDS;
}

const printable = (max: number) =>
  z.string().max(max * 4).transform((v) => v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max)).transform((v) => v || null);

const eventSchema = z.object({
  awb: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$/),
  status: z.enum(CARRIER_STATUSES).nullish(),
  event_code: z.string().regex(/^[A-Za-z0-9_.:-]{1,60}$/).nullish(),
  event_at: z.string().datetime({ offset: true }),
  location: printable(120).nullish(),
  description: printable(300).nullish(),
  reason_code: z.string().regex(/^[a-z0-9_]{1,60}$/).nullish(),
  attempt: z.number().int().min(1).max(100).nullish(),
  event_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/).nullish(),
});
const bodySchema = z.object({ events: z.array(eventSchema).min(1).max(100) });

/** Same scan delivered twice (with or without a carrier event id) -> same key. */
function dedupeKey(e: z.infer<typeof eventSchema>): string {
  if (e.event_id) return `wh:${e.event_id}`;
  const basis = [e.awb, e.status ?? "", e.event_code ?? "", new Date(e.event_at).toISOString(), e.location ?? ""].join("|");
  return `wh:${createHash("sha256").update(basis).digest("hex").slice(0, 40)}`;
}

export function parseSignedWebhook(input: CourierWebhook): CourierResult<TrackingEvent[]> {
  const valid = verifyWebhookSignature({
    secret: input.secret,
    header: input.headers[WEBHOOK_SIGNATURE_HEADER],
    rawBody: input.rawBody,
    now: input.now,
  });
  if (!valid) return courierFailure("signature_invalid", "Webhook signature is missing or not valid", false, 401);
  let json: unknown;
  try {
    json = JSON.parse(input.rawBody);
  } catch {
    return courierFailure("payload_invalid", "Webhook body is not JSON", false, 400);
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return courierFailure("payload_invalid", "Webhook body does not match the expected shape", false, 400);
  return {
    ok: true,
    data: parsed.data.events.map((e) => ({
      awb: e.awb,
      status: e.status ?? null,
      eventCode: e.event_code ?? e.status ?? "scan",
      eventAt: new Date(e.event_at).toISOString(),
      location: e.location ?? null,
      description: e.description ?? null,
      reasonCode: e.reason_code ?? null,
      attempt: e.attempt ?? null,
      dedupeKey: dedupeKey(e),
    })),
  };
}
