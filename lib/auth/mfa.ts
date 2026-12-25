import "server-only";

import { sql } from "drizzle-orm";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { accountChange, attemptsUsedUp, authServiceFailure, clearAttempts, logAccountEvent, takeAttempt } from "@/lib/auth/account";
import type { AccountSession } from "@/lib/auth/guards";
import { generateRecoveryCodes, hashRecoveryCode } from "@/lib/auth/recovery-codes";
import { getServerSessionContext } from "@/lib/auth/server";
import type { MfaState } from "@/lib/auth/sign-in-url";
import { withLoginTransaction, type DbTx } from "@/lib/db/pool";
import type { ActionFailure } from "@/lib/db/errors";
import { createSupabaseServerClient } from "@/lib/supabase/server";

type AuthClient = Awaited<ReturnType<typeof createSupabaseServerClient>>;
export type MfaFactor = { id: string; name: string | null; createdAt: string };

/** For /mfa-challenge, /mfa-setup and My profile. No secret and no code is in here. */
export type MfaOverview = {
  state: MfaState;
  enrolled: boolean;
  roleRequired: boolean;
  /** Connected authenticator apps. */
  factors: MfaFactor[];
  /** Unused recovery codes. Null while the second step is missing. */
  recoveryCodesLeft: number | null;
};

export async function listTotpFactors(supabase: AuthClient): Promise<{ verified: MfaFactor[]; unverified: MfaFactor[] } | ActionFailure> {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) {
    console.error("[mfa] authenticators could not be read", error.code ?? error.message);
    return authServiceFailure(error) ?? { ok: false, error: "auth_unavailable" };
  }
  const totp = data.all.filter((f) => f.factor_type === "totp");
  const pick = (status: string) =>
    totp.filter((f) => f.status === status).map((f) => ({ id: f.id, name: f.friendly_name ?? null, createdAt: f.created_at }));
  return { verified: pick("verified"), unverified: pick("unverified") };
}

/** Null when nobody is signed in. Throws when Supabase Auth does not answer. */
export async function getMfaOverview(): Promise<MfaOverview | null> {
  const session = await getServerSessionContext();
  const { accessToken } = session;
  if (!accessToken) return null;
  const { state, enrolled, roleRequired } = session.mfa;
  if (!enrolled) return { state, enrolled, roleRequired, factors: [], recoveryCodesLeft: null };
  const factors = await listTotpFactors(await createSupabaseServerClient());
  if ("ok" in factors) throw new Error(`Two-step login could not be read: ${factors.error}`);
  const recoveryCodesLeft =
    state !== "ok"
      ? null
      : await withLoginTransaction(async (tx) => {
          const rows = await tx.execute<{ n: number }>(sql`select app.mfa_recovery_remaining(${accessToken}) as n`);
          return rows[0]?.n ?? 0;
        });
  return { state, enrolled, roleRequired, factors: factors.verified, recoveryCodesLeft };
}

/**
 * Checks one code from an authenticator app. Success moves this login session to the second step (new cookies) and returns
 * its new token. Every wrong code is counted and logged.
 */
export async function checkCode(
  supabase: AuthClient,
  session: AccountSession,
  factorId: string,
  code: string
): Promise<{ ok: true; accessToken: string } | ActionFailure> {
  if (!(await takeAttempt(session.accessToken, "code"))) return attemptsUsedUp(session, "code");
  const { data, error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
  if (error || !data) {
    const service = error && authServiceFailure(error);
    if (service) return service;
    await logAccountEvent(session, {
      action: AUDIT_ACTIONS.authMfaChallengeFailed,
      entityType: "auth_account",
      entityId: session.userId,
      summary: "Authenticator code refused",
      status: "failed",
      metadata: { reason: error?.code ?? "no_session" },
    });
    return { ok: false, error: "invalid_code", fieldErrors: { code: ["code_incorrect"] } };
  }
  await clearAttempts(data.access_token, "code");
  return { ok: true, accessToken: data.access_token };
}

/** Removes authenticators at Supabase Auth. Throws, so the surrounding transaction rolls back. */
export async function removeFactors(supabase: AuthClient, ids: readonly string[]): Promise<void> {
  for (const factorId of ids) {
    const { error } = await supabase.auth.mfa.unenroll({ factorId });
    if (error) throw error;
  }
}

/** Replaces all recovery codes and logs it in one transaction. The plain codes exist only in the returned value. */
export async function issueRecoveryCodes(
  session: AccountSession,
  accessToken: string,
  entry: { action: typeof AUDIT_ACTIONS.authMfaEnabled | typeof AUDIT_ACTIONS.authMfaCodesRegenerated; summary: string; metadata?: Record<string, unknown> },
  effect?: () => Promise<void>
): Promise<string[]> {
  const codes = generateRecoveryCodes();
  const hashes = codes.map((c) => hashRecoveryCode(session.userId, c));
  await accountChange({
    session,
    accessToken,
    secondStepDone: true,
    entry: { ...entry, entityType: "auth_account", entityId: session.userId },
    store: async (tx: DbTx) => {
      await tx.execute(sql`select app.mfa_recovery_store(${accessToken}, ${`{${hashes.join(",")}}`}::text[])`);
    },
    effect,
  });
  return codes;
}
