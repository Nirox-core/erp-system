import "server-only";

import { headers } from "next/headers";
import { forbidden, redirect } from "next/navigation";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logAction, logNonSessionAction } from "@/lib/audit/log-action";
import { EXPECTED_TENANT_HEADER } from "@/lib/auth/expected-tenant";
import { can, type Permission } from "@/lib/auth/rbac";
import { REQUEST_PATH_HEADER, signInUrl, type MfaState } from "@/lib/auth/sign-in-url";
import {
  getServerSessionContext,
  hasTenantSession,
  noWorkspacePath,
  type SessionContext,
  type TenantSession,
} from "@/lib/auth/server";
import { withSessionTenant } from "@/lib/db/pool";
import { mapDbError, dbErrorDetail, type ActionFailure } from "@/lib/db/errors";

type GuardResult =
  | { ok: true; session: TenantSession }
  | { ok: false; failure: ActionFailure };

/** People, roles and billing belong to the customer. Postgres refuses these writes as well (OM085). */
const IMPERSONATION_BLOCKED: ReadonlySet<Permission> = new Set<Permission>(["members.manage", "billing.manage"]);

/** An outage at Supabase Auth says nothing about the user, so it is neither a sign-out nor a denial. */
function authUnanswered(session: SessionContext, target: string): boolean {
  if (!session.uncertain || session.endedByInactivity) return false;
  console.error(`[auth] Supabase Auth did not answer; refused ${target}`);
  return true;
}

/** HTTP status for a refused guard. */
export function guardFailureStatus(failure: ActionFailure): 401 | 403 | 503 {
  if (failure.error === "session_invalid") return 401;
  return failure.error === "auth_unavailable" ? 503 : 403;
}

/** Plain-text answer for downloads the guard refused. */
export function guardFailureResponse(failure: ActionFailure, headers: HeadersInit): Response {
  const status = guardFailureStatus(failure);
  const text = { 401: "Unauthorized", 403: "Forbidden", 503: "Service unavailable" }[status];
  return new Response(text, { status, headers });
}

/**
 * Entry guard for every tenant server action / route handler:
 *  - Auth did not answer  -> `auth_unavailable`: nothing runs, but nobody is called signed out and nothing is logged as denied
 *  - no verified session  -> `auth.access_denied` via audit_writer (outside any tenant tx)
 *  - second step missing  -> `mfa_required` (detail "challenge" or "setup"), logged like an unauthenticated denial
 *  - page rendered for another workspace -> `workspace_changed`, nothing runs
 *  - missing permission   -> `auth.access_denied` (status denied) in the caller's tenant tx
 */
export async function guardTenantAction(
  permission: Permission | null,
  target: string
): Promise<GuardResult> {
  const session = await getServerSessionContext();
  if (authUnanswered(session, target)) return { ok: false, failure: { ok: false, error: "auth_unavailable" } };
  const pending = await mfaPending(session, target);
  if (pending) return { ok: false, failure: pending };
  if (!hasTenantSession(session)) {
    await logAnonymousDenial(target, session.userId ? "no_workspace" : "unauthenticated");
    const error = session.impersonationEnded ? "impersonation_expired" : session.workspaceSuspended ? "workspace_suspended" : "session_invalid";
    return { ok: false, failure: { ok: false, error } };
  }
  // Leaving a stale tab's workspace through the switcher must keep working.
  if (target !== "workspace.switch") {
    const expected = (await headers()).get(EXPECTED_TENANT_HEADER);
    if (expected !== null && expected !== session.tenantId) {
      return { ok: false, failure: { ok: false, error: "workspace_changed" } };
    }
  }
  if (permission && session.impersonation && IMPERSONATION_BLOCKED.has(permission)) {
    await recordDenied(session, permission, target);
    return { ok: false, failure: { ok: false, error: "impersonation_restricted" } };
  }
  if (permission && !can(session.role, permission)) {
    await recordDenied(session, permission, target);
    return { ok: false, failure: { ok: false, error: "forbidden" } };
  }
  return { ok: true, session };
}

/** The refusal for a session whose second step is missing, or null. */
async function mfaPending(session: SessionContext, target: string): Promise<ActionFailure | null> {
  if (!session.userId || session.mfa.state === "ok") return null;
  await logAnonymousDenial(target, "mfa_required");
  return { ok: false, error: "mfa_required", detail: session.mfa.state };
}

export type AccountSession = SessionContext & { userId: string; accessToken: string };

/**
 * Entry guard for actions on the signed-in person's own login (password, two-step login). Every role may use them, with or
 * without a workspace. `allowed` lists the two-step states the action accepts. Refused during support access: the change
 * would hit the admin's own login but be logged in the customer's workspace.
 */
export async function guardAccountAction(
  target: string,
  allowed: readonly MfaState[],
  options?: { allowPasswordRecoveryChallenge?: boolean }
): Promise<{ ok: true; session: AccountSession } | { ok: false; failure: ActionFailure }> {
  const session = await getServerSessionContext();
  if (authUnanswered(session, target)) return { ok: false, failure: { ok: false, error: "auth_unavailable" } };
  if (!session.userId || !session.accessToken) {
    await logAnonymousDenial(target, "unauthenticated");
    return { ok: false, failure: { ok: false, error: "session_invalid" } };
  }
  if (session.impersonation || session.impersonationEnded) return { ok: false, failure: { ok: false, error: "impersonation_restricted" } };
  if (
    !allowed.includes(session.mfa.state) &&
    !(options?.allowPasswordRecoveryChallenge && session.passwordRecoveryOnly && session.mfa.state === "challenge")
  ) {
    const failure = (await mfaPending(session, target)) ?? { ok: false as const, error: "mfa_state_changed" as const };
    return { ok: false, failure };
  }
  return { ok: true, session: session as AccountSession };
}

const DENIAL_SUMMARY = {
  no_workspace: "Denied (no active workspace)",
  mfa_required: "Denied (second step missing)",
  unauthenticated: "Unauthenticated request denied",
};

/**
 * Durable record of a denial without a tenant session (via audit_writer), coalesced per
 * client + target so anonymous clients and stale tabs cannot flood audit_logs.
 */
export async function logAnonymousDenial(
  target: string,
  reason: keyof typeof DENIAL_SUMMARY
): Promise<void> {
  const fingerprint = await clientFingerprint();
  const suppressed = admitAnonymousAudit(`denied:${fingerprint}:${target}`);
  if (suppressed === null) return;
  await logNonSessionAction({
    actorType: "system",
    action: AUDIT_ACTIONS.authAccessDenied,
    entityType: "route",
    entityId: target,
    summary: `${DENIAL_SUMMARY[reason]}: ${target}`,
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
  await withSessionTenant(session, (tx) =>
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

/** Where a signed-out page request goes: back to the same page after signing in, with the reason when idle. */
export async function signInPath(session: SessionContext, fallback: string): Promise<string> {
  const requested = (await headers()).get(REQUEST_PATH_HEADER);
  return signInUrl(requested ?? fallback, session.endedByInactivity ? "idle" : null);
}

/** Where a signed-in page request without a usable workspace goes: the second step (with the way back) or onboarding. */
export async function workspaceEntryPath(session: SessionContext, fallback: string): Promise<string> {
  return noWorkspacePath(session, (await headers()).get(REQUEST_PATH_HEADER) ?? fallback);
}

/**
 * Page guard for server components: unauthenticated → /sign-in, second step missing → /mfa-*, no workspace → /onboarding,
 * missing permission → durable `auth.access_denied` row, then Next's forbidden() (HTTP 403).
 */
export async function requirePagePermission(
  permission: Permission,
  target: string
): Promise<TenantSession> {
  const session = await getServerSessionContext();
  if (!session.userId) redirect(await signInPath(session, target));
  if (!hasTenantSession(session)) redirect(await workspaceEntryPath(session, target));
  if (!can(session.role, permission)) {
    await recordDenied(session, permission, target);
    forbidden();
  }
  return session;
}

export type PlatformSession = SessionContext & { userId: string; accessToken: string };

async function recordPlatformDenial(session: SessionContext, target: string): Promise<void> {
  if (!hasTenantSession(session)) {
    await logAnonymousDenial(target, session.userId ? "no_workspace" : "unauthenticated");
    return;
  }
  await withSessionTenant(session, (tx) =>
    logAction(tx, {
      action: AUDIT_ACTIONS.authAccessDenied,
      entityType: "route",
      entityId: target,
      summary: "Denied platform administration",
      status: "denied",
      metadata: { permission: "super_admin", role: session.role },
    })
  );
}

/**
 * Entry guard for every control-plane action and read. `isPlatformAdmin` comes from Postgres
 * (platform_admins, resolved from the verified token); each RPC checks it again under lock.
 */
export async function guardPlatformAdmin(
  target: string
): Promise<{ ok: true; session: PlatformSession } | { ok: false; failure: ActionFailure }> {
  const session = await getServerSessionContext();
  const pending = session.isPlatformAdmin ? await mfaPending(session, target) : null;
  if (pending) return { ok: false, failure: pending };
  if (session.userId && session.accessToken && session.isPlatformAdmin) {
    return { ok: true, session: session as PlatformSession };
  }
  if (authUnanswered(session, target)) return { ok: false, failure: { ok: false, error: "auth_unavailable" } };
  await recordPlatformDenial(session, target);
  return { ok: false, failure: { ok: false, error: session.userId ? "forbidden" : "session_invalid" } };
}

/** Page guard for /admin: anonymous -> /sign-in, everyone who is not a super admin -> HTTP 403. */
export async function requirePlatformAdmin(target: string): Promise<PlatformSession> {
  const guard = await guardPlatformAdmin(target);
  if (guard.ok) return guard.session;
  if (guard.failure.error === "mfa_required") redirect(await workspaceEntryPath(await getServerSessionContext(), target));
  if (guardFailureStatus(guard.failure) !== 403) redirect(await signInPath(await getServerSessionContext(), target));
  forbidden();
}
