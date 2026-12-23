import "server-only";

import { sql } from "drizzle-orm";

import type { AiTask } from "@/adapters/ai/types";
import type { TenantSession } from "@/lib/auth/server";
import { mapDbError, dbErrorDetail, type AppErrorCode } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { withSessionTenant, type DbTx } from "@/lib/db/pool";

import type { AiTextIssue } from "./dto";
import { AI_ERROR_CODES, AiError } from "./errors";
import { resolveAiRoute, type AiRoute, type AiUsage } from "./provider";

/** Credits per request. Priced here, checked and counted in Postgres. */
export const AI_CREDIT_COST = { copilot: 1, digest: 1, forecast: 2, listing_optimizer: 1, bill_ocr: 3 } as const;
export type AiFeature = keyof typeof AI_CREDIT_COST;

export async function loadTenantAi(tx: DbTx): Promise<{ sandboxMode: boolean; baseCurrency: string; countryCode: string }> {
  const rows = await tx.execute<{ sandbox_mode: boolean; base_currency: string; country_code: string }>(sql`
    select sandbox_mode, btrim(base_currency::text) as base_currency, btrim(country_code::text) as country_code from public.tenants`);
  const row = rows[0];
  if (!row) throw new Error("Tenant row not visible in its own context");
  return { sandboxMode: row.sandbox_mode, baseCurrency: row.base_currency, countryCode: row.country_code };
}

/** `startedAt` is when the request began: the time its first queries took counts against the provider budget too. */
export const routeFor = (task: AiTask, tenantSandbox: boolean, startedAt: number): AiRoute => resolveAiRoute(task, { tenantSandbox, env: process.env, startedAt });

export type Settle = (tx: DbTx, outcome: { model: string; usage: AiUsage }) => Promise<number | null>;

/**
 * Reserve credits -> run -> settle. `run` settles inside the transaction that stores its result, so a stored
 * answer is always paid for and a failed one never is. Any error refunds; if the process dies, Postgres
 * returns the reservation after 15 minutes.
 */
export async function withAiCredits<T>(
  session: TenantSession,
  opts: { feature: AiFeature; key: string; route: AiRoute; metadata?: Record<string, string | number | boolean> },
  run: (settle: Settle, usageId: string) => Promise<T>
): Promise<T> {
  const usageId = await withSessionTenant(session, async (tx) => {
    const rows = await tx.execute<{ r: { usage_id: string } }>(sql`
      select app.rpc_ai_credit_reserve(${opts.feature}, ${AI_CREDIT_COST[opts.feature]}::int, ${opts.key}, ${JSON.stringify(opts.metadata ?? {})}::jsonb) as r`);
    const id = rows[0]?.r.usage_id;
    if (!id) throw new Error("rpc_ai_credit_reserve returned no id");
    return id;
  });
  const finish = async (tx: DbTx, p: Record<string, unknown>) => {
    const payload = { provider: opts.route.provider, sandbox: opts.route.sandbox, model: opts.route.model, ...p };
    const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_ai_credit_settle(${usageId}::uuid, ${JSON.stringify(payload)}::jsonb) as r`);
    return rpcDto<{ status: string; remaining: number | null }>(rows[0]?.r, "rpc_ai_credit_settle");
  };
  const tokens = (u: AiUsage | null) => ({ input_tokens: u?.inputTokens ?? null, output_tokens: u?.outputTokens ?? null });
  try {
    return await run(async (tx, o) => {
      const res = await finish(tx, { ok: true, model: o.model, ...tokens(o.usage) });
      // The reservation was swept while the provider was slow: do not hand out an unpaid answer.
      if (res.status !== "settled") throw new AiError(AI_ERROR_CODES.providerError, "timeout");
      return res.remaining;
    }, usageId);
  } catch (err) {
    const code = err instanceof AiError && /^[a-z0-9_]{1,60}$/.test(err.detail) ? err.detail : "internal";
    try {
      await withSessionTenant(session, (tx) => finish(tx, { ok: false, error_code: code, ...tokens(err instanceof AiError ? err.usage : null) }));
    } catch (refundErr) {
      console.error(`[ai] refund of usage ${usageId} failed; Postgres returns it after 15 minutes`, refundErr instanceof Error ? refundErr.message : typeof refundErr);
    }
    throw err;
  }
}

const TEXT_ONLY: readonly AppErrorCode[] = ["ai_credits_exhausted", "ai_live_not_enabled", "ai_provider_error", "feature_disabled", "trial_ended", "no_subscription"];

/** For features whose figures stand without AI text: turns an expected AI failure into a note, rethrows the rest. */
export function textIssue(err: unknown, context: string, alsoExpected: readonly AppErrorCode[] = []): NonNullable<AiTextIssue> {
  const code = mapDbError(err);
  if (!code || !(TEXT_ONLY.includes(code) || alsoExpected.includes(code))) throw err;
  console.warn(`[ai:${context}] computed text used: ${code} (${dbErrorDetail(err) ?? "no detail"})`);
  return { error: code, detail: dbErrorDetail(err) };
}
