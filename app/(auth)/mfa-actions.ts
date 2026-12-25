"use server";

import { isAuthError } from "@supabase/supabase-js";
import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { accountChange, attemptsUsedUp, authServiceFailure, checkCurrentPassword, requestJson } from "@/lib/auth/account";
import { guardAccountAction, toActionFailure } from "@/lib/auth/guards";
import { checkCode, issueRecoveryCodes, listTotpFactors, removeFactors } from "@/lib/auth/mfa";
import { hashRecoveryCode, normalizeRecoveryCode } from "@/lib/auth/recovery-codes";
import { invalidInput } from "@/lib/catalog/action-helpers";
import { withLoginTransaction } from "@/lib/db/pool";
import type { ActionFailure, ActionResult, ActionResultWith } from "@/lib/db/errors";
import { sendSecurityEmail } from "@/lib/email/security-email";
import { ACCOUNT_AUTH_TIMEOUT_MS, createSupabaseServerClient } from "@/lib/supabase/server";

const codeSchema = z.string().max(20).transform((v) => v.replace(/[\s-]/g, "")).pipe(z.string().regex(/^\d{6}$/, "code_format"));
const factorCodeSchema = z.object({ factorId: z.guid(), code: codeSchema });
const passwordSchema = z.object({ currentPassword: z.string({ error: "password_required" }).min(1, "password_required").max(200) });
const proofSchema = passwordSchema.extend({ code: codeSchema });

const client = () => createSupabaseServerClient({ timeoutMs: ACCOUNT_AUTH_TIMEOUT_MS });
const STATE_CHANGED: ActionFailure = { ok: false, error: "mfa_state_changed" };

/** Refusals from Supabase Auth and Postgres become an answer; anything else is logged and thrown. */
function mfaFailure(err: unknown, context: string): ActionFailure {
  const service = isAuthError(err) ? authServiceFailure(err) : null;
  return service ?? toActionFailure(err, context);
}

export type MfaEnrollment = {
  factorId: string;
  /** SVG as a data: URL, made by Supabase Auth. */
  qrCode: string;
  /** For typing into the app by hand. */
  secret: string;
};

/**
 * Starts connecting an authenticator app. Nothing changes until its first code is checked. An unlocked screen must not be
 * enough to connect someone else's phone: the current password is always needed, and a code from the old app when there is
 * one. That includes the forced setup: a session may have been open for hours when its role starts to need two-step login.
 */
export async function startMfaEnrollAction(proof?: { currentPassword: string; code?: string }): Promise<ActionResultWith<MfaEnrollment>> {
  const guard = await guardAccountAction("auth.mfa_enroll", ["ok", "setup"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const supabase = await client();
  try {
    let factors = await listTotpFactors(supabase);
    if ("ok" in factors) return factors;
    if (session.mfa.enrolled || factors.verified.length > 0) {
      // A form without a code field: it was opened before another tab connected an app.
      if (proof && proof.code === undefined) return STATE_CHANGED;
      const parsed = proofSchema.safeParse(proof);
      if (!parsed.success) return invalidInput(parsed.error);
      const current = factors.verified[0];
      if (!current) return STATE_CHANGED;
      const wrong = await checkCurrentPassword(session, parsed.data.currentPassword, AUDIT_ACTIONS.authMfaEnabled);
      if (wrong) return wrong;
      const checked = await checkCode(supabase, session, current.id, parsed.data.code);
      if (!checked.ok) return checked;
      factors = await listTotpFactors(supabase);
      if ("ok" in factors) return factors;
    } else {
      const parsed = passwordSchema.safeParse(proof ?? {});
      if (!parsed.success) return invalidInput(parsed.error);
      const wrong = await checkCurrentPassword(session, parsed.data.currentPassword, AUDIT_ACTIONS.authMfaEnabled);
      if (wrong) return wrong;
    }
    // Attempts that were never finished.
    await removeFactors(supabase, factors.unverified.map((f) => f.id));
    const { data, error } = await supabase.auth.mfa.enroll({
      factorType: "totp",
      issuer: "Omnichannel ERP",
      friendlyName: `Authenticator app (${new Date().toISOString()})`,
    });
    if (error) throw error;
    return { ok: true, data: { factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret } };
  } catch (err) {
    return mfaFailure(err, "mfa-enroll");
  }
}

/** First code from the new app: turns two-step login on, replaces an older app, and returns ten recovery codes, once. */
export async function verifyMfaEnrollAction(factorId: string, code: string): Promise<ActionResultWith<{ recoveryCodes: string[] }>> {
  const guard = await guardAccountAction("auth.mfa_enroll_verify", ["ok", "setup"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const parsed = factorCodeSchema.safeParse({ factorId, code });
  if (!parsed.success) return invalidInput(parsed.error);
  const supabase = await client();
  let recoveryCodes: string[];
  try {
    const factors = await listTotpFactors(supabase);
    if ("ok" in factors) return factors;
    if (!factors.unverified.some((f) => f.id === parsed.data.factorId)) return STATE_CHANGED;
    const checked = await checkCode(supabase, session, parsed.data.factorId, parsed.data.code);
    if (!checked.ok) return checked;
    const old = factors.verified.map((f) => f.id);
    // Supabase Auth itself drops other unfinished setups at this point (covered by a test).
    try {
      recoveryCodes = await issueRecoveryCodes(
        session,
        checked.accessToken,
        { action: AUDIT_ACTIONS.authMfaEnabled, summary: old.length > 0 ? "Authenticator app replaced" : "Two-step login turned on", metadata: { replaced: old.length > 0 } },
        () => removeFactors(supabase, old)
      );
    } catch (err) {
      // Without codes and an audit row it does not count: take the new app off again.
      console.error("[mfa] two-step login could not be recorded; removing the new authenticator", err);
      await removeFactors(supabase, [parsed.data.factorId]);
      await supabase.auth.refreshSession();
      throw err;
    }
  } catch (err) {
    return mfaFailure(err, "mfa-enroll-verify");
  }
  await sendSecurityEmail("mfaEnabled", session.email);
  revalidatePath("/", "layout");
  return { ok: true, data: { recoveryCodes } };
}

/** Second step of signing in. */
export async function verifyMfaChallengeAction(factorId: string, code: string): Promise<ActionResult> {
  const guard = await guardAccountAction("auth.mfa_challenge", ["challenge"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const parsed = factorCodeSchema.safeParse({ factorId, code });
  if (!parsed.success) return invalidInput(parsed.error);
  const supabase = await client();
  try {
    const checked = await checkCode(supabase, session, parsed.data.factorId, parsed.data.code);
    if (!checked.ok) return checked;
    try {
      await accountChange({
        session,
        accessToken: checked.accessToken,
        secondStepDone: true,
        entry: { action: AUDIT_ACTIONS.authMfaChallengePassed, entityType: "auth_account", entityId: session.userId, summary: "Second step passed" },
      });
    } catch (err) {
      // Fail closed, as at sign-in: no audit row, no session.
      await supabase.auth.signOut({ scope: "local" });
      throw err;
    }
  } catch (err) {
    return mfaFailure(err, "mfa-challenge");
  }
  revalidatePath("/", "layout");
  return { ok: true };
}

/** Turns two-step login off. Owners and platform admins can only replace their app (startMfaEnrollAction). */
export async function disableMfaAction(currentPassword: string, code: string): Promise<ActionResult> {
  const guard = await guardAccountAction("auth.mfa_disable", ["ok"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  if (session.mfa.roleRequired) return { ok: false, error: "mfa_enforced" };
  const parsed = proofSchema.safeParse({ currentPassword, code });
  if (!parsed.success) return invalidInput(parsed.error);
  const supabase = await client();
  try {
    const factors = await listTotpFactors(supabase);
    if ("ok" in factors) return factors;
    const current = factors.verified[0];
    if (!current) return STATE_CHANGED;
    const wrong = await checkCurrentPassword(session, parsed.data.currentPassword, AUDIT_ACTIONS.authMfaDisabled);
    if (wrong) return wrong;
    const checked = await checkCode(supabase, session, current.id, parsed.data.code);
    if (!checked.ok) return checked;
    await accountChange({
      session,
      accessToken: checked.accessToken,
      secondStepDone: true,
      entry: { action: AUDIT_ACTIONS.authMfaDisabled, entityType: "auth_account", entityId: session.userId, summary: "Two-step login turned off" },
      // Postgres checks the role again, whatever this session believed.
      store: async (tx) => {
        await tx.execute(sql`select app.mfa_recovery_clear(${checked.accessToken})`);
      },
      effect: () => removeFactors(supabase, [...factors.unverified, ...factors.verified].map((f) => f.id)),
    });
    const { error } = await supabase.auth.refreshSession();
    if (error) console.error("[mfa] the session could not be renewed after turning two-step login off", error.code ?? error.message);
  } catch (err) {
    return mfaFailure(err, "mfa-disable");
  }
  await sendSecurityEmail("mfaDisabled", session.email);
  revalidatePath("/", "layout");
  return { ok: true };
}

/** Ten new recovery codes, returned once. The old ones stop working in the same moment. */
export async function regenerateRecoveryCodesAction(code: string): Promise<ActionResultWith<{ recoveryCodes: string[] }>> {
  const guard = await guardAccountAction("auth.mfa_codes", ["ok"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const parsed = z.object({ code: codeSchema }).safeParse({ code });
  if (!parsed.success) return invalidInput(parsed.error);
  const supabase = await client();
  let recoveryCodes: string[];
  try {
    const factors = await listTotpFactors(supabase);
    if ("ok" in factors) return factors;
    const current = factors.verified[0];
    if (!current) return STATE_CHANGED;
    const checked = await checkCode(supabase, session, current.id, parsed.data.code);
    if (!checked.ok) return checked;
    recoveryCodes = await issueRecoveryCodes(session, checked.accessToken, { action: AUDIT_ACTIONS.authMfaCodesRegenerated, summary: "Recovery codes replaced" });
  } catch (err) {
    return mfaFailure(err, "mfa-codes");
  }
  await sendSecurityEmail("recoveryCodesRegenerated", session.email);
  return { ok: true, data: { recoveryCodes } };
}

/**
 * Lost phone: one recovery code removes the old authenticator. It does not open the workspace: the session stays at the
 * first step, and roles that need two-step login must connect a new app next.
 */
export async function recoverMfaWithCodeAction(recoveryCode: string): Promise<ActionResultWith<{ next: "/mfa-setup" }>> {
  const guard = await guardAccountAction("auth.mfa_recovery", ["challenge"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const refused: ActionFailure = { ok: false, error: "recovery_code_invalid", fieldErrors: { recoveryCode: ["code_incorrect"] } };
  const normalized = typeof recoveryCode === "string" ? normalizeRecoveryCode(recoveryCode) : null;
  if (!normalized) return refused;
  try {
    const request = await requestJson();
    const result = await withLoginTransaction(async (tx) => {
      const rows = await tx.execute<{ result: string }>(sql`
        select app.mfa_recovery_consume(${session.accessToken}, ${hashRecoveryCode(session.userId, normalized)},
                                        ${session.homeTenantId}::uuid, ${request}::jsonb) as result`);
      return rows[0]?.result;
    });
    if (result === "locked") return await attemptsUsedUp(session, "recovery_code");
    // The second step is still missing, so this session came from an emailed link: a mailbox must not replace the phone.
    if (result === "not_applicable") return { ok: false, error: "recovery_needs_password" };
    if (result !== "used") return refused;
  } catch (err) {
    return mfaFailure(err, "mfa-recovery");
  }
  await sendSecurityEmail("recoveryCodeUsed", session.email);
  revalidatePath("/", "layout");
  return { ok: true, data: { next: "/mfa-setup" } };
}
