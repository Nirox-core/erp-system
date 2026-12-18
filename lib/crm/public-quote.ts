import "server-only";

import { randomUUID } from "node:crypto";

import { headers } from "next/headers";

import { clientFingerprint } from "@/lib/audit/anon-limiter";
import { withPublicLinkDb } from "@/lib/db";
import { dbErrorDetail, mapDbError } from "@/lib/db/errors";
import { signBrandingUrl, signProductImageUrls } from "@/lib/supabase/storage";

import { toPublicQuote, type PublicQuoteDto, type PublicQuoteServerRef, type PublicQuoteState } from "./dto";
import { createRateLimiter } from "./rate-limit";
import { hashQuoteToken, isQuoteLinkShape } from "./token";

/**
 * Anonymous buyer access to one quotation. The database role behind it (audit_writer) can execute
 * two functions and read no table. Unknown, revoked, superseded and malformed links are all
 * "unavailable", so a caller cannot tell them apart.
 */
const readsPerClient = createRateLimiter({ max: 60 });
const pdfsPerClient = createRateLimiter({ max: 12 });
const responsesPerClient = createRateLimiter({ max: 10 });
// Keyed by link, so rotating (or forging) the client address does not help against one quote.
const pdfsPerLink = createRateLimiter({ max: 30 });
const responsesPerLink = createRateLimiter({ max: 10 });

export type PublicQuoteFailure = { ok: false; reason: "unavailable" | "rate_limited" };
type Loaded = { ok: true; quote: PublicQuoteDto; server: PublicQuoteServerRef };

async function fetchQuote(slug: string, hash: string): Promise<Loaded | PublicQuoteFailure> {
  const payload = await withPublicLinkDb(async (tx) => {
    const rows = await tx<{ quote: unknown }[]>`select app.public_quote_get(${slug}, ${hash}) as quote`;
    return rows[0]?.quote ?? null;
  });
  return payload ? { ok: true, ...toPublicQuote(payload) } : { ok: false, reason: "unavailable" };
}

/** For the PDF route: the DTO plus the server-only image reference. Never pass `server` to a client. */
export async function loadPublicQuoteForPdf(slug: string, token: string): Promise<Loaded | PublicQuoteFailure> {
  if (!isQuoteLinkShape(slug, token)) return { ok: false, reason: "unavailable" };
  const hash = hashQuoteToken(token);
  if (!pdfsPerClient.take(await clientFingerprint()) || !pdfsPerLink.take(hash)) return { ok: false, reason: "rate_limited" };
  return fetchQuote(slug, hash);
}

/** For the portal page: buyer DTO with 10-minute signed logo / thumbnail URLs. */
export async function getPublicQuote(slug: string, token: string): Promise<{ ok: true; quote: PublicQuoteDto; timeZone: string } | PublicQuoteFailure> {
  if (!isQuoteLinkShape(slug, token)) return { ok: false, reason: "unavailable" };
  if (!readsPerClient.take(await clientFingerprint())) return { ok: false, reason: "rate_limited" };
  const res = await fetchQuote(slug, hashQuoteToken(token));
  if (!res.ok) return res;
  const { quote, server } = res;
  const seller = { ...quote.seller, logoUrl: await signBrandingUrl(server.tenantId, server.logoPath) };
  const timeZone = server.timeZone ?? "UTC";
  if (quote.state === "expired" || !("lines" in quote)) return { ok: true, timeZone, quote: { ...quote, seller } };
  const signed = await signProductImageUrls(server.tenantId, [...new Set(server.images.map((i) => i.path))]);
  const byLine = new Map(server.images.map((i) => [i.lineNo, signed.get(i.path) ?? null]));
  return {
    ok: true,
    timeZone,
    quote: { ...quote, seller, lines: quote.lines.map((l) => ({ ...l, imageUrl: byLine.get(l.lineNo) ?? null })) },
  };
}

export type PublicQuoteResponse =
  | { ok: true; applied: boolean; state: PublicQuoteState }
  | { ok: false; reason: "unavailable" | "expired" | "closed" | "invalid" | "rate_limited"; field?: string };

/**
 * Accept / request changes. Quote, deal, stock hold, notification and audit row commit in one
 * database transaction; a repeat returns applied = false and writes nothing.
 */
export async function respondToPublicQuote(input: {
  slug: string;
  token: string;
  action: "accept" | "request_changes";
  name: string;
  message: string | null;
}): Promise<PublicQuoteResponse> {
  if (!isQuoteLinkShape(input.slug, input.token)) return { ok: false, reason: "unavailable" };
  const hash = hashQuoteToken(input.token);
  const client = await clientFingerprint();
  if (!responsesPerClient.take(client) || !responsesPerLink.take(hash)) return { ok: false, reason: "rate_limited" };
  const requestId = (await headers()).get("x-request-id") ?? randomUUID();
  // Hashed client reference only: no IP, no link secret.
  const metadata = JSON.stringify({ channel: "quote_portal", request_id: requestId.slice(0, 80), client_ref: client });
  try {
    const result = await withPublicLinkDb(async (tx) => {
      const rows = await tx<{ result: { applied: boolean; state: PublicQuoteState } }[]>`
        select app.public_quote_respond(${input.slug}, ${hash}, ${input.action}, ${input.name}, ${input.message},
          ${metadata}::text::jsonb) as result`;
      return rows[0]?.result;
    });
    if (!result) throw new Error("public_quote_respond returned no row");
    return { ok: true, applied: result.applied, state: result.state };
  } catch (err) {
    const code = mapDbError(err);
    if (code === "quote_link") return { ok: false, reason: dbErrorDetail(err) === "expired" ? "expired" : "unavailable" };
    if (code === "quote_state") return { ok: false, reason: "closed" };
    if (code === "invalid_input") return { ok: false, reason: "invalid", field: dbErrorDetail(err) === "name" ? "name" : "message" };
    console.error("[public-quote] response failed", { requestId, message: err instanceof Error ? err.message : "unknown" });
    throw err;
  }
}
