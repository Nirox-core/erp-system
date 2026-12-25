import "server-only";

import { sql } from "drizzle-orm";
import { headers } from "next/headers";

import { withLoginTransaction } from "@/lib/db/pool";

import { clientAddressGroup, rateLimitKey, toRateLimitResult, type RateLimitResult, type RateLimitRow, type RateLimitScope } from "./rate-limit-core";

export { rateLimitedFailure, rateLimitedResponse, type RateLimitResult } from "./rate-limit-core";

/**
 * Who is calling. On Vercel the platform writes both headers itself, so a client cannot choose them. On another host the
 * proxy in front must overwrite x-forwarded-for; until then only the limit per email address holds.
 */
export async function clientAddress(): Promise<string> {
  const h = await headers();
  const forwarded = (process.env.VERCEL ? h.get("x-vercel-forwarded-for") : null) ?? h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? "";
  return clientAddressGroup(forwarded.split(",")[0] ?? "");
}

/**
 * Counts one attempt in Postgres, shared by all instances and committed before anything is checked. `email` must be
 * normalized already. Throws when Postgres does not answer: callers refuse the attempt then.
 */
export async function takeRateLimit(scope: RateLimitScope, email: string | null): Promise<RateLimitResult> {
  const client = rateLimitKey(scope, "client", await clientAddress());
  const account = email === null ? null : rateLimitKey(scope, "account", email);
  return withLoginTransaction(async (tx) => {
    const rows = await tx.execute<RateLimitRow>(sql`select * from app.auth_rate_limit_take(${scope}, ${client}, ${account})`);
    if (!rows[0]) throw new Error("auth_rate_limit_take returned no row");
    return toRateLimitResult(rows[0]);
  });
}

/** After a correct sign-in. Failing here only leaves the count higher than needed, so it never stops the sign-in. */
export async function releaseRateLimit(scope: RateLimitScope, email: string): Promise<void> {
  try {
    const client = rateLimitKey(scope, "client", await clientAddress());
    await withLoginTransaction((tx) => tx.execute(sql`select app.auth_rate_limit_release(${scope}, ${client}, ${rateLimitKey(scope, "account", email)})`));
  } catch (err) {
    console.error("[auth] attempt count could not be reset", err instanceof Error ? err.message : typeof err);
  }
}
