import "server-only";

import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { cache } from "react";
import { z } from "zod";

import { requestMeta } from "@/lib/audit/request-meta";
import { dbErrorDetail } from "@/lib/db/errors";
import { bootstrapSession, endIdleSession, resolveImpersonation, type BootstrapRow, type IdleEnd } from "@/lib/db/pool";
import { toIso } from "@/lib/db/timestamps";
import { mfaUrl, type MfaState } from "@/lib/auth/sign-in-url";
import { IMPERSONATION_COOKIE, loadImpersonationKeys } from "@/lib/platform/impersonation-cookie";
import { readImpersonationCookie } from "@/lib/platform/impersonation-token";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { isMembershipRole, type MembershipRole } from "@/types";

/** Preference only: the DB re-checks membership for this tenant on every transaction. */
export const ACTIVE_TENANT_COOKIE = "oms_active_tenant";

export type Membership = {
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  role: MembershipRole;
  onboardingCompleted: boolean;
};

/** Safe to pass to the shell: no token, no hash. */
export type ImpersonationState = {
  active: true;
  sessionId: string;
  targetTenantId: string;
  targetTenantName: string;
  expiresAt: string;
  actorEmail: string;
};

export type SessionContext = {
  /** public.users.id, resolved by Postgres from the verified access token. */
  userId: string | null;
  tenantId: string | null;
  role: MembershipRole | null;
  email: string | null;
  fullName: string | null;
  isPlatformAdmin: boolean;
  memberships: Membership[];
  /** Server-only. Re-verified by Postgres in every transaction; never sent to the client. */
  accessToken: string | null;
  /** Set while a platform admin works inside a customer workspace (drives the banner). */
  impersonation: ImpersonationState | null;
  /**
   * The impersonation cookie is present but its session is stopped, expired or invalid. The session
   * then has no workspace at all: support must never fall back silently into another one.
   */
  impersonationEnded: boolean;
  /** Signed in, but every workspace the user belongs to is suspended. */
  workspaceSuspended: boolean;
  /** Server-only lookup hash for `withSessionTenant()`; never sent to the client. */
  impersonationHash: string | null;
  /** Two-step login of this session, decided by Postgres. While `state` is not "ok" there is no tenant and no role. */
  mfa: { state: MfaState; enrolled: boolean; roleRequired: boolean };
  /** Emailed reset link opened before a password exists on this session. */
  passwordRecoveryOnly: boolean;
  /** auth.sessions.id from the verified access token; server-only. */
  authSessionId: string | null;
  /** Workspace whose log gets this person's own sign-in events. Also set while the second step is pending. */
  homeTenantId: string | null;
  /** Not signed in any more: this request found the session idle and ended it. */
  endedByInactivity: boolean;
  /** Auth or the database did not answer, so "signed out" is not certain: do not clean up on the strength of it. */
  uncertain: boolean;
};

const ANONYMOUS: SessionContext = {
  userId: null,
  tenantId: null,
  role: null,
  email: null,
  fullName: null,
  isPlatformAdmin: false,
  memberships: [],
  accessToken: null,
  impersonation: null,
  impersonationEnded: false,
  workspaceSuspended: false,
  impersonationHash: null,
  mfa: { state: "ok", enrolled: false, roleRequired: false },
  passwordRecoveryOnly: false,
  authSessionId: null,
  homeTenantId: null,
  endedByInactivity: false,
  uncertain: false,
};

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isInvalidTokenError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "28000"
  );
}

/** Ends an idle session in Postgres (which also writes the audit row) for the browser that holds this token. */
export async function closeIdleSession(accessToken: string): Promise<IdleEnd> {
  const preferred = z.guid().safeParse((await cookies()).get(ACTIVE_TENANT_COOKIE)?.value);
  return endIdleSession(accessToken, preferred.success ? preferred.data : null, await requestMeta());
}

/** Workspaces the user can enter. Suspended ones are left out (Postgres refuses them with OM082). */
export function membershipsFromRows(rows: BootstrapRow[]): Membership[] {
  const out: Membership[] = [];
  for (const row of rows) {
    if (!row.tenant_id || !row.tenant_name || !row.tenant_slug || !isMembershipRole(row.role) || row.tenant_suspended) continue;
    out.push({
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      tenantSlug: row.tenant_slug,
      role: row.role,
      onboardingCompleted: row.onboarding_completed === true,
    });
  }
  return out;
}

/** Anything but a known answer counts as pending. */
export function mfaStateFromRow(row: BootstrapRow): MfaState {
  return row.mfa_state === "ok" ? "ok" : row.mfa_state === "setup" ? "setup" : "challenge";
}

export function authSessionIdFromToken(accessToken: string): string | null {
  const payload = decodeJwtPayload(accessToken);
  const id = payload?.session_id;
  return typeof id === "string" ? id : null;
}

/** Preferred tenant if the user is still a member, else the first membership. */
export function pickActiveMembership(
  memberships: Membership[],
  preferredTenantId: string | undefined
): Membership | null {
  return memberships.find((m) => m.tenantId === preferredTenantId) ?? memberships[0] ?? null;
}

/**
 * Verified server session, memoised per request.
 *
 * 1. `getClaims()` verifies the access-token signature (JWKS for ES256/RS256, Auth server for
 *    HS256) and refreshes it when close to expiry.
 * 2. The token from the same cookie store must carry the verified `sub` + `session_id`.
 * 3. Postgres (`app.session_bootstrap`) independently verifies the token and binds it to a live
 *    `auth.sessions` row before resolving the user and memberships.
 */
export const getServerSessionContext = cache(async (): Promise<SessionContext> => {
  const supabase = await createSupabaseServerClient();
  const { data: claimsData, error: claimsError } = await supabase.auth.getClaims();
  const claims = claimsData?.claims;
  if (claimsError && isAuthRetryableFetchError(claimsError)) return { ...ANONYMOUS, uncertain: true };
  if (claimsError || !claims?.sub) return ANONYMOUS;

  const { data: sessionData } = await supabase.auth.getSession();
  const accessToken = sessionData.session?.access_token;
  if (!accessToken) return ANONYMOUS;
  const payload = decodeJwtPayload(accessToken);
  if (!payload || payload.sub !== claims.sub || payload.session_id !== claims.session_id) {
    return ANONYMOUS;
  }

  let rows: BootstrapRow[];
  try {
    rows = await bootstrapSession(accessToken);
  } catch (err) {
    if (!isInvalidTokenError(err)) throw err;
    // Revoked session, banned user, or unprovisioned account: treat as signed out.
    if (dbErrorDetail(err) !== "session_idle") return ANONYMOUS;
    try {
      await closeIdleSession(accessToken);
    } catch (closeErr) {
      // Postgres refuses the idle session either way. The next request, or the sweep job, ends and logs it.
      console.error("[auth] idle session could not be closed", closeErr);
      return { ...ANONYMOUS, endedByInactivity: true, uncertain: true };
    }
    return { ...ANONYMOUS, endedByInactivity: true };
  }
  const first = rows[0];
  if (!first) return ANONYMOUS;

  const memberships = membershipsFromRows(rows);
  const cookieStore = await cookies();
  const isPlatformAdmin = first.is_platform_admin === true;
  const active = pickActiveMembership(memberships, cookieStore.get(ACTIVE_TENANT_COOKIE)?.value);
  const base: SessionContext = {
    ...ANONYMOUS,
    userId: first.user_id,
    email: first.email,
    fullName: first.full_name,
    isPlatformAdmin,
    accessToken,
    mfa: { state: mfaStateFromRow(first), enrolled: first.mfa_enrolled === true, roleRequired: first.mfa_role_required === true },
    passwordRecoveryOnly: first.password_recovery_only === true,
    authSessionId: authSessionIdFromToken(accessToken),
    homeTenantId: active?.tenantId ?? null,
  };
  // Second step missing: signed in, but in no workspace and with no role, so every guard refuses.
  if (base.mfa.state !== "ok") return { ...base, memberships };

  // Only a platform admin's cookie means anything; for anyone else it is a leftover from another login.
  const supportCookie = cookieStore.get(IMPERSONATION_COOKIE)?.value;
  if (isPlatformAdmin && supportCookie) {
    const keys = loadImpersonationKeys();
    const hash = keys ? readImpersonationCookie(supportCookie, first.user_id, keys) : null;
    const live = hash ? await resolveImpersonation(accessToken, hash) : null;
    if (!hash || !live) return { ...base, impersonationEnded: true };
    return {
      ...base,
      tenantId: live.tenant_id,
      role: "tenant_admin",
      memberships: [
        {
          tenantId: live.tenant_id,
          tenantName: live.tenant_name,
          tenantSlug: live.tenant_slug,
          role: "tenant_admin",
          onboardingCompleted: live.onboarding_completed,
        },
      ],
      impersonation: {
        active: true,
        sessionId: live.session_id,
        targetTenantId: live.tenant_id,
        targetTenantName: live.tenant_name,
        expiresAt: toIso(live.expires_at),
        actorEmail: first.email,
      },
      impersonationHash: hash,
    };
  }

  return {
    ...base,
    tenantId: active?.tenantId ?? null,
    role: active?.role ?? null,
    memberships,
    workspaceSuspended: memberships.length === 0 && rows.some((r) => r.tenant_suspended === true),
  };
});

/**
 * Asks Supabase Auth, so the page can say it before four steps are filled in. The rule itself is in
 * app.rpc_onboard_tenant. The token's own `email_verified` claim is not used: people can edit that metadata.
 */
export async function isEmailConfirmed(): Promise<boolean> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getUser();
  if (error) {
    // Unknown is not "no": let them try, Postgres decides.
    console.error("[auth] email confirmation could not be read", error.message);
    return true;
  }
  return Boolean(data.user.email_confirmed_at);
}

export type TenantSession = SessionContext & {
  userId: string;
  tenantId: string;
  role: MembershipRole;
  accessToken: string;
};

export function hasTenantSession(session: SessionContext): session is TenantSession {
  return Boolean(session.userId && session.tenantId && session.role && session.accessToken);
}

/** Clears a dead impersonation cookie, closes its database session and returns to the admin's own workspace. */
export const IMPERSONATION_ENDED_PATH = "/api/admin/impersonation/ended";

/** Where a signed-in page request without an enterable workspace goes. */
export function noWorkspacePath(session: SessionContext, next: string | null = null): string {
  if (session.mfa.state !== "ok") return mfaUrl(session.mfa.state, next);
  return session.impersonationEnded ? IMPERSONATION_ENDED_PATH : "/onboarding";
}

export const activeTenantCookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: 60 * 60 * 24 * 180,
};
