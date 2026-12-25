import "server-only";

import { createHash } from "node:crypto";

import { headers } from "next/headers";

/**
 * Coalesces unauthenticated audit writes (auth.access_denied without a session,
 * auth.login_failed) so an anonymous client — or a stale tab — cannot flood the immutable
 * audit_logs table. At most one durable row per (client, key) per window; the next row
 * written for that key carries how many repeats were suppressed, so nothing is hidden.
 *
 * Per server instance (in-memory): it bounds rows, not attempts. The attempts themselves are limited in Postgres
 * for all instances together (lib/auth/rate-limit.ts).
 */
const WINDOW_MS = 60_000;
const MAX_KEYS = 10_000;

type Entry = { windowStart: number; suppressed: number };
const entries = new Map<string, Entry>();

export async function clientFingerprint(): Promise<string> {
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || "unknown";
  // Hashed: raw IPs are personal data and are not stored in audit metadata.
  return createHash("sha256").update(`anon-audit:${ip}`).digest("hex").slice(0, 32);
}

/** Returns null to suppress the write, or the number of repeats suppressed since the last row. */
export function admitAnonymousAudit(key: string, now = Date.now()): number | null {
  const entry = entries.get(key);
  if (entry && now - entry.windowStart < WINDOW_MS) {
    entry.suppressed += 1;
    return null;
  }
  const suppressed = entry?.suppressed ?? 0;
  entries.delete(key);
  entries.set(key, { windowStart: now, suppressed: 0 });
  if (entries.size > MAX_KEYS) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
  return suppressed;
}
