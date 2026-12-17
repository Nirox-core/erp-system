import "server-only";

import { cookies } from "next/headers";
import { cache } from "react";

import { bootstrapSession, type BootstrapRow } from "@/lib/db/pool";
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

export function membershipsFromRows(rows: BootstrapRow[]): Membership[] {
  const out: Membership[] = [];
  for (const row of rows) {
    if (!row.tenant_id || !row.tenant_name || !row.tenant_slug || !isMembershipRole(row.role)) continue;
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
    // Revoked session, banned user, or unprovisioned account: treat as signed out.
    if (isInvalidTokenError(err)) return ANONYMOUS;
    throw err;
  }
  const first = rows[0];
  if (!first) return ANONYMOUS;

  const memberships = membershipsFromRows(rows);
  const cookieStore = await cookies();
  const active = pickActiveMembership(memberships, cookieStore.get(ACTIVE_TENANT_COOKIE)?.value);

  return {
    userId: first.user_id,
    tenantId: active?.tenantId ?? null,
    role: active?.role ?? null,
    email: first.email,
    fullName: first.full_name,
    isPlatformAdmin: first.is_platform_admin === true,
    memberships,
    accessToken,
  };
});

export type TenantSession = SessionContext & {
  userId: string;
  tenantId: string;
  role: MembershipRole;
  accessToken: string;
};

export function hasTenantSession(session: SessionContext): session is TenantSession {
  return Boolean(session.userId && session.tenantId && session.role && session.accessToken);
}

export const activeTenantCookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: 60 * 60 * 24 * 180,
};
