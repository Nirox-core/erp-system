import "server-only";

import { cookies } from "next/headers";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction, logNonSessionAction } from "@/lib/audit/log-action";
import {
  ACTIVE_TENANT_COOKIE,
  activeTenantCookieOptions,
  membershipsFromRows,
  mfaStateFromRow,
  pickActiveMembership,
} from "@/lib/auth/server";
import type { MfaState } from "@/lib/auth/sign-in-url";
import { bootstrapSession, withVerifiedTenant } from "@/lib/db/pool";

export type LoginMethod = "password" | "emailed_link";

/**
 * Records `auth.login` for a fresh token. Inside the active tenant's transaction when the user may enter one (actor-bound
 * row); otherwise via audit_writer with no actor: no workspace yet, or the second step is still missing.
 */
export async function recordLogin(accessToken: string, method: LoginMethod): Promise<{ tenantId: string | null; mfa: MfaState }> {
  const rows = await bootstrapSession(accessToken);
  const first = rows[0];
  if (!first) throw new Error("Session bootstrap returned no user");
  const mfa = mfaStateFromRow(first);
  const cookieStore = await cookies();
  const active = pickActiveMembership(membershipsFromRows(rows), cookieStore.get(ACTIVE_TENANT_COOKIE)?.value);
  if (active && mfa === "ok") {
    await withVerifiedTenant(accessToken, active.tenantId, (tx) =>
      logAction(tx, { action: AUDIT_ACTIONS.authLogin, entityType: "auth_session", summary: "Signed in", metadata: { method } })
    );
  } else {
    await logNonSessionAction({
      actorType: "system",
      action: AUDIT_ACTIONS.authLogin,
      entityType: "auth_session",
      tenantId: active?.tenantId ?? null,
      summary: mfa === "ok" ? "Signed in (no workspace yet)" : "Signed in (second step pending)",
      status: "success",
      metadata: { user_ref: first.user_id, method, second_step: mfa },
    });
  }
  if (active) cookieStore.set(ACTIVE_TENANT_COOKIE, active.tenantId, activeTenantCookieOptions);
  return { tenantId: active?.tenantId ?? null, mfa };
}
