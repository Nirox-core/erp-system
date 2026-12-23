"use server";

import { sql, type SQL } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import type { z } from "zod";

import { guardPlatformAdmin, toActionFailure } from "@/lib/auth/guards";
import { invalidInput } from "@/lib/catalog/action-helpers";
import type { ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { withPlatformTransaction } from "@/lib/db/pool";
import type { AiCreditGrantResult, FailureKind, PlanChangeResult, QuotaMetric } from "@/lib/platform/dto";
import { endImpersonation, startImpersonation, type StartedImpersonation } from "@/lib/platform/impersonation";
import { IMPERSONATION_COOKIE, impersonationCookieOptions, loadImpersonationKeys } from "@/lib/platform/impersonation-cookie";
import { mintImpersonationCookie } from "@/lib/platform/impersonation-token";
import {
  adminPlanChangeSchema,
  aiCreditGrantSchema,
  featureFlagSchema,
  impersonationStartSchema,
  quotaOverrideSchema,
  requeueSchema,
  sandboxModeSchema,
  tenantSuspendSchema,
} from "@/lib/platform/schemas";

/**
 * Super-admin mutations. Order: guardPlatformAdmin (denial audited) -> Zod (reason required) -> one
 * app.rpc_admin_* call. Each RPC re-verifies the super admin, refuses to run while impersonating
 * (OM084) and writes its own immutable audit row in the same transaction, so nothing is logged twice
 * here. A workspace id is a target chosen by a verified super admin, never a tenant context.
 */
async function platformMutation<S extends z.ZodTypeAny, T>(
  target: string,
  schema: S,
  input: unknown,
  call: (v: z.output<S>) => SQL
): Promise<ActionResultWith<T>> {
  const guard = await guardPlatformAdmin(target);
  if (!guard.ok) return guard.failure;
  const parsed = schema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const data = await withPlatformTransaction(guard.session.accessToken, async (tx) => {
      const rows = await tx.execute<{ r: unknown }>(sql`select ${call(parsed.data as z.output<S>)} as r`);
      return rpcDto<T>(rows[0]?.r, target);
    });
    revalidatePath("/admin", "layout");
    return { ok: true, data };
  } catch (err) {
    return toActionFailure(err, target);
  }
}

/** Any plan, including downgrades and the internal plan. OM017 names the first quota that would not fit. */
export async function adminChangePlanAction(input: z.input<typeof adminPlanChangeSchema>): Promise<ActionResultWith<PlanChangeResult>> {
  return platformMutation("admin.plan.change", adminPlanChangeSchema, input, (v) =>
    sql`app.rpc_admin_plan_change(${v.tenantId}::uuid, ${v.planCode}, ${v.reason}, ${v.allowOverLimit})`);
}

export async function adminSetQuotaOverrideAction(
  input: z.input<typeof quotaOverrideSchema>
): Promise<ActionResultWith<{ metric: QuotaMetric; used: number; planLimit: number | null; overridden: boolean; limit: number | null }>> {
  return platformMutation("admin.quota.override", quotaOverrideSchema, input, (v) =>
    sql`app.rpc_admin_quota_override_set(${v.tenantId}::uuid, ${v.metric}, ${v.mode === "clear" ? "clear" : "set"}, ${v.limit ?? null}::bigint, ${v.reason})`);
}

/** Extra AI credits for the current month, on top of the plan. Safe to retry with the same requestKey. Use the ai_credits quota override for a lasting change. */
export async function adminGrantAiCreditsAction(input: z.input<typeof aiCreditGrantSchema>): Promise<ActionResultWith<AiCreditGrantResult>> {
  return platformMutation("admin.ai_credits.grant", aiCreditGrantSchema, input, (v) =>
    sql`app.rpc_admin_ai_credit_grant(${v.tenantId}::uuid, ${v.credits}::int, ${v.reason}, ${v.requestKey})`);
}

export async function adminSuspendTenantAction(
  input: z.input<typeof tenantSuspendSchema>
): Promise<ActionResultWith<{ tenantId: string; name: string; suspended: boolean }>> {
  return platformMutation("admin.tenant.suspend", tenantSuspendSchema, input, (v) =>
    sql`app.rpc_admin_tenant_suspend(${v.tenantId}::uuid, ${v.suspend}, ${v.reason})`);
}

/** Sandbox <-> Live for one workspace, Tenant #1 included. Existing connections keep the mode they were created in. */
export async function adminSetSandboxModeAction(
  tenantId: string,
  sandboxMode: boolean,
  reason: string
): Promise<ActionResultWith<{ tenantId: string; name: string; sandboxMode: boolean }>> {
  return platformMutation("admin.tenant.sandbox_mode", sandboxModeSchema, { tenantId, sandboxMode, reason }, (v) =>
    sql`app.rpc_admin_sandbox_mode_set(${v.tenantId}::uuid, ${v.sandboxMode}, ${v.reason})`);
}

export async function adminSetFeatureFlagAction(
  input: z.input<typeof featureFlagSchema>
): Promise<ActionResultWith<{ tenantId: string | null; flagKey: string; old: boolean | null; enabled: boolean | null }>> {
  return platformMutation("admin.flag.set", featureFlagSchema, input, (v) =>
    sql`app.rpc_admin_feature_flag_set(${v.tenantId}::uuid, ${v.flagKey}, ${v.enabled}::boolean, ${v.reason})`);
}

export async function adminRequeueJobAction(
  input: z.input<typeof requeueSchema>
): Promise<ActionResultWith<{ kind: FailureKind; id: string; tenantId: string; status: string }>> {
  return platformMutation("admin.job.requeue", requeueSchema, input, (v) => sql`app.rpc_admin_requeue(${v.kind}, ${v.id}::uuid, ${v.reason})`);
}

/**
 * Opens a 30-minute support session. The cookie is HttpOnly, HMAC-signed and bound to this user;
 * the database keeps only the token's hash and re-checks it in every transaction.
 */
export async function startImpersonationAction(targetTenantId: string, reason: string): Promise<ActionResultWith<StartedImpersonation>> {
  const guard = await guardPlatformAdmin("admin.impersonation.start");
  if (!guard.ok) return guard.failure;
  const parsed = impersonationStartSchema.safeParse({ tenantId: targetTenantId, reason });
  if (!parsed.success) return invalidInput(parsed.error);
  const keys = loadImpersonationKeys();
  if (!keys) return { ok: false, error: "encryption_unavailable" };
  try {
    const { cookie, sessionHash } = mintImpersonationCookie(guard.session.userId, keys);
    const started = await startImpersonation(guard.session.accessToken, parsed.data.tenantId, parsed.data.reason, sessionHash);
    (await cookies()).set(IMPERSONATION_COOKIE, cookie, impersonationCookieOptions);
    revalidatePath("/", "layout");
    return { ok: true, data: started };
  } catch (err) {
    return toActionFailure(err, "admin.impersonation.start");
  }
}

/** Revokes in the database first: if that fails the cookie stays and the banner keeps showing. */
export async function stopImpersonationAction(): Promise<ActionResultWith<{ ended: number }>> {
  const guard = await guardPlatformAdmin("admin.impersonation.stop");
  if (!guard.ok) return guard.failure;
  try {
    const ended = await endImpersonation(guard.session.accessToken, "stopped");
    (await cookies()).delete(IMPERSONATION_COOKIE);
    revalidatePath("/", "layout");
    return { ok: true, data: { ended } };
  } catch (err) {
    return toActionFailure(err, "admin.impersonation.stop");
  }
}
