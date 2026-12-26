/** Pure half of the shared attempt limits (app.auth_rate_limit_take, migration 033). */
import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";

export type RateLimitScope = "sign_in" | "password_reset" | "reset_confirm" | "resend_confirmation";

export type RateLimitResult = {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
  /** True for the first refusal of a window: the moment to log and alert. */
  hitLimitNow: boolean;
  limitedBy: "client" | "account" | null;
};

/** One IPv6 customer owns a whole /64, so the last 64 bits are left out. */
export function clientAddressGroup(address: string): string {
  const value = address.trim().toLowerCase().split("%")[0] ?? "";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value)?.[1];
  if (mapped && isIPv4(mapped)) return mapped;
  if (!isIPv6(value)) return isIPv4(value) ? value : "unknown";
  const [head = "", tail] = value.split("::");
  const groups = (part: string) => (part ? part.split(":") : []);
  const left = groups(head);
  const right = groups(tail ?? "");
  // A dotted IPv4 ending stands for two groups; only the count matters here.
  const size = (list: string[]) => list.length + (list.at(-1)?.includes(".") ? 1 : 0);
  const full = tail === undefined ? left : [...left, ...Array<string>(8 - size(left) - size(right)).fill("0"), ...right];
  return `${full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** What Postgres stores: never the address. The scope is part of it, so keys of two scopes cannot be compared. */
export function rateLimitKey(scope: RateLimitScope, kind: "client" | "account", value: string): string {
  return createHash("sha256").update(`rate-limit:${scope}:${kind}:${value}`).digest("hex");
}

export type RateLimitRow = {
  allowed: boolean;
  remaining: number;
  retry_after_seconds: number;
  hit_limit_now: boolean;
  limited_by: "client" | "account" | null;
};

export function toRateLimitResult(row: RateLimitRow): RateLimitResult {
  return {
    allowed: row.allowed,
    remaining: row.remaining,
    retryAfterSeconds: row.retry_after_seconds,
    hitLimitNow: row.hit_limit_now,
    limitedBy: row.limited_by,
  };
}

/** Action answer for a refused attempt; `retryAfterSeconds` is for the "try again in n minutes" text. */
export function rateLimitedFailure(retryAfterSeconds: number): { ok: false; error: "rate_limited"; retryAfterSeconds: number } {
  return { ok: false, error: "rate_limited", retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)) };
}

/** HTTP answer for a refused attempt. */
export function rateLimitedResponse(retryAfterSeconds: number): Response {
  const failure = rateLimitedFailure(retryAfterSeconds);
  return Response.json(
    { error: failure.error, retryAfterSeconds: failure.retryAfterSeconds },
    { status: 429, headers: { "cache-control": "no-store", "retry-after": String(failure.retryAfterSeconds) } }
  );
}
