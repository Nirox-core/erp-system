import "server-only";

import { forbidden, redirect } from "next/navigation";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logAction, logNonSessionAction } from "@/lib/audit/log-action";
import { can, type Permission } from "@/lib/auth/rbac";
import {
  getServerSessionContext,
  hasTenantSession,
  type TenantSession,
} from "@/lib/auth/server";
import { withVerifiedTenant } from "@/lib/db/pool";
import { mapDbError, dbErrorDetail, type ActionFailure } from "@/lib/db/errors";

type GuardResult =
  | { ok: true; session: TenantSession }
  | { ok: false; failure: ActionFailure };

/**
 * Entry guard for every tenant server action / route handler:
 *  - no verified session  -> `auth.access_denied` via audit_writer (outside any tenant tx)
 *  - missing permission   -> `auth.access_denied` (status denied) in the caller's tenant tx
 */
export async function guardTenantAction(
  permission: Permission | null,
  target: string
): Promise<GuardResult> {
  const session = await getServerSessionContext();
  if (!hasTenantSession(session)) {
    await logAnonymousDenial(target, session.userId ? "no_workspace" : "unauthenticated");
    return { ok: false, failure: { ok: false, error: "session_invalid" } };
  }
  if (permission && !can(session.role, permission)) {
    await recordDenied(session, permission, target);
    return { ok: false, failure: { ok: false, error: "forbidden" } };
  }
  return { ok: true, session };
}

/**
 * Durable record of a denial without a tenant session (via audit_writer), coalesced per
 * client + target so anonymous clients and stale tabs cannot flood audit_logs.
 */
export async function logAnonymousDenial(
  target: string,
  reason: "unauthenticated" | "no_workspace"
): Promise<void> {
  const fingerprint = await clientFingerprint();
  const suppressed = admitAnonymousAudit(`denied:${fingerprint}:${target}`);
  if (suppressed === null) return;
  await logNonSessionAction({
    actorType: "system",
    action: AUDIT_ACTIONS.authAccessDenied,
    entityType: "route",
    entityId: target,
    summary: reason === "no_workspace" ? `Denied (no active workspace): ${target}` : `Unauthenticated request denied: ${target}`,
    status: "denied",
    metadata: { reason, client_ref: fingerprint, suppressed_repeats: suppressed },
  });
}

/** Durable record of an authenticated RBAC denial (its own committed transaction). */
export async function recordDenied(
  session: TenantSession,
  permission: Permission,
  target: string
): Promise<void> {
  await withVerifiedTenant(session.accessToken, session.tenantId, (tx) =>
    logAction(tx, {
      action: AUDIT_ACTIONS.authAccessDenied,
      entityType: "route",
      entityId: target,
      summary: `Denied ${permission} for ${session.role}`,
      status: "denied",
      metadata: { permission, role: session.role },
    })
  );
}

/** Convert expected RPC/trigger errors to an ActionFailure; rethrow anything unexpected. */
export function toActionFailure(err: unknown, context: string): ActionFailure {
  const code = mapDbError(err);
  if (!code) {
    console.error(`[action:${context}] unexpected failure`, err);
    throw err;
  }
  return { ok: false, error: code, detail: dbErrorDetail(err) };
}

/**
 * Page guard for server components: unauthenticated → /sign-in, no workspace → /onboarding,
 * missing permission → durable `auth.access_denied` row, then Next's forbidden() (HTTP 403).
 */
export async function requirePagePermission(
  permission: Permission,
  target: string
): Promise<TenantSession> {
  const session = await getServerSessionContext();
  if (!session.userId) redirect(`/sign-in?next=${encodeURIComponent(target)}`);
  if (!hasTenantSession(session)) redirect("/onboarding");
  if (!can(session.role, permission)) {
    await recordDenied(session, permission, target);
    forbidden();
  }
  return session;
}
