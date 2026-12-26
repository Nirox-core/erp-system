"use server";

import { createHash } from "node:crypto";

import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logNonSessionAction, type LogActionInput } from "@/lib/audit/log-action";
import { accountChange, AccountRefusal, authServiceFailure, checkCurrentPassword, logAccountEvent, requestJson } from "@/lib/auth/account";
import { guardAccountAction, toActionFailure, type AccountSession } from "@/lib/auth/guards";
import { changePasswordSchema, resetPasswordSchema } from "@/lib/auth/password-policy";
import { recordLogin } from "@/lib/auth/record-login";
import { clearResetLink, readResetLink, RESET_CONFIRM_PATH, RESET_LINK_FAILED_PATH } from "@/lib/auth/reset-link";
import { mfaUrl } from "@/lib/auth/sign-in-url";
import { rateLimitedFailure, takeRateLimit, type RateLimitResult } from "@/lib/auth/rate-limit";
import { invalidInput } from "@/lib/catalog/action-helpers";
import { withLoginTransaction } from "@/lib/db/pool";
import type { ActionFailure, ActionResult } from "@/lib/db/errors";
import { sendSecurityEmail } from "@/lib/email/security-email";
import { configuredAppOrigin } from "@/lib/logistics/routing";
import { IMPERSONATION_COOKIE } from "@/lib/platform/impersonation-cookie";
import { ACCOUNT_AUTH_TIMEOUT_MS, createDetachedAuthClient, createSupabaseServerClient } from "@/lib/supabase/server";

const emailSchema = z.string().trim().toLowerCase().email().max(254);

export type PasswordResetRequestResult = { ok: true } | { ok: false; error: "invalid_input" | "rate_limited" | "auth_unavailable"; retryAfterSeconds?: number };

/**
 * Asks Supabase Auth to email a reset link. The answer is the same for every address and is given before Auth is asked, so
 * neither its text nor its timing tells whether an account exists. The limit counts known and unknown addresses alike.
 */
export async function requestPasswordResetAction(email: string): Promise<PasswordResetRequestResult> {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  const address = parsed.data;
  const emailHash = createHash("sha256").update(address).digest("hex");
  const client = await clientFingerprint();
  let limit: RateLimitResult;
  try {
    limit = await takeRateLimit("password_reset", address);
  } catch (err) {
    console.error("[auth] reset limit unavailable; no link sent", err);
    return { ok: false, error: "auth_unavailable" };
  }
  after(async () => {
    try {
      await sendResetLink(address, emailHash, client, limit);
    } catch (err) {
      console.error("[auth] password reset request failed", err);
    }
  });
  return limit.allowed ? { ok: true } : rateLimitedFailure(limit.retryAfterSeconds);
}

async function sendResetLink(address: string, emailHash: string, client: string, limit: RateLimitResult): Promise<void> {
  const { allowed } = limit;
  // A client over its own limit gets one row a minute however many addresses it tries: audit rows can never be deleted.
  const suppressed = admitAnonymousAudit(limit.limitedBy === "client" ? `password_reset_limited:${client}` : `password_reset:${client}:${emailHash}`);
  if (suppressed !== null) {
    await logNonSessionAction({
      actorType: "system",
      action: AUDIT_ACTIONS.authPasswordResetRequested,
      entityType: "auth_account",
      summary: allowed ? "Reset link requested" : "Reset link requested too often",
      status: allowed ? "success" : "denied",
      metadata: { email_sha256: emailHash, client_ref: client, suppressed_repeats: suppressed },
    });
  }
  if (!allowed) return;
  // Never the request's own host: a forged Host header would put someone else's address in the email.
  const origin = configuredAppOrigin(process.env.NEXT_PUBLIC_APP_URL, process.env.APP_PUBLIC_URL);
  if (!origin) {
    console.error("[auth] no reset link sent: NEXT_PUBLIC_APP_URL / APP_PUBLIC_URL is not set");
    return;
  }
  const { error } = await createDetachedAuthClient().auth.resetPasswordForEmail(address, { redirectTo: `${origin}/auth/callback` });
  if (error) console.error("[auth] reset link could not be sent", error.code ?? error.message);
}

/**
 * The "Continue" button after an emailed link was opened (app/auth/callback): spends the one-time token, starts a session
 * (HttpOnly cookies) and goes on to the new password, or to the second step first when the account has one.
 */
export async function confirmResetLinkAction(): Promise<void> {
  const link = await readResetLink();
  if (!link) redirect(RESET_LINK_FAILED_PATH);
  // Every person shares this server's address at Supabase Auth: one client must not use up the checks of all others.
  let refusal: "rate_limited" | "auth_unavailable" | null;
  try {
    refusal = (await takeRateLimit("reset_confirm", null)).allowed ? null : "rate_limited";
  } catch (err) {
    console.error("[auth] limit for emailed links unavailable", err);
    refusal = "auth_unavailable";
  }
  if (refusal) redirect(`${RESET_CONFIRM_PATH}?error=${refusal}`);
  const supabase = await createSupabaseServerClient({ timeoutMs: ACCOUNT_AUTH_TIMEOUT_MS });
  const { data, error } =
    "token_hash" in link
      ? await supabase.auth.verifyOtp({ type: "recovery", token_hash: link.token_hash })
      : await supabase.auth.exchangeCodeForSession(link.code);
  const outage = error && authServiceFailure(error);
  if (outage) {
    // The link was not used: keep it for another try.
    console.error("[auth] emailed link could not be checked", error.code ?? error.message);
    redirect(`${RESET_CONFIRM_PATH}?error=${outage.error}`);
  }
  await clearResetLink();
  if (error || !data.session) {
    console.warn("[auth] emailed link refused", error?.code ?? "no_session");
    redirect(RESET_LINK_FAILED_PATH);
  }

  let login: Awaited<ReturnType<typeof recordLogin>>;
  try {
    login = await recordLogin(data.session.access_token, "emailed_link");
  } catch (err) {
    // Fail closed, as at sign-in: no audit row, no session.
    console.error("[auth] audit write for an emailed link failed; revoking session", err);
    await supabase.auth.signOut({ scope: "local" });
    redirect(RESET_LINK_FAILED_PATH);
  }
  // Support access belongs to the login it was started from.
  const cookieStore = await cookies();
  if (cookieStore.get(IMPERSONATION_COOKIE)) cookieStore.delete(IMPERSONATION_COOKIE);

  const target = ("code" in link && link.next) || "/reset-password";
  // Supabase Auth changes a password only after the second step when the account has one.
  redirect(login.mfa === "challenge" ? mfaUrl("challenge", target) : target);
}

/** What Supabase Auth says about a new password. Throws, so the surrounding transaction rolls back. */
async function setPassword(supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>, password: string): Promise<void> {
  const { error } = await supabase.auth.updateUser({ password });
  if (!error) return;
  const known: Record<string, string> = { same_password: "password_same", weak_password: "password_weak" };
  const problem = error.code ? known[error.code] : undefined;
  if (problem) throw new AccountRefusal({ ok: false, error: "invalid_input", fieldErrors: { newPassword: [problem] } });
  // No answer is not "nothing changed": Auth may have finished it.
  if (isAuthRetryableFetchError(error)) throw new AccountRefusal({ ok: false, error: "password_unconfirmed" });
  const failure: ActionFailure | null = error.code === "insufficient_aal" ? { ok: false, error: "mfa_required", detail: "challenge" } : authServiceFailure(error);
  if (failure) throw new AccountRefusal(failure);
  throw error;
}

/** The refusal for the person. An unknown outcome is logged on its own, because the transaction with the audit row is gone. */
async function refusalAnswer(session: AccountSession, refusal: AccountRefusal, action: LogActionInput["action"]): Promise<ActionFailure> {
  if (refusal.failure.error === "password_unconfirmed") {
    console.error("[auth] no answer to a change of sign-in details; the outcome is unknown");
    try {
      await logAccountEvent(session, {
        action,
        entityType: "auth_account",
        entityId: session.userId,
        summary: "Change of sign-in details not confirmed; it may have happened",
        status: "failed",
      });
    } catch (err) {
      // The person must still hear that the outcome is unknown.
      console.error("[auth] the unknown outcome could not be logged", err);
    }
    await sendSecurityEmail("passwordUnconfirmed", session.email);
  }
  return refusal.failure;
}

async function endOtherSessions(supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>): Promise<void> {
  // Auth already ends them when the password changes; this covers a version or setting where it does not.
  const { error } = await supabase.auth.signOut({ scope: "others" });
  if (error) console.error("[auth] other sessions could not be ended", error.code ?? error.message);
}

/** New password after an emailed link. Postgres decides whether this session came from one, and lets it happen once. */
export async function completePasswordResetAction(newPassword: string, confirmPassword: string): Promise<ActionResult> {
  const guard = await guardAccountAction("auth.password_reset", ["ok", "setup"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const parsed = resetPasswordSchema.safeParse({ newPassword, confirmPassword });
  if (!parsed.success) return invalidInput(parsed.error);

  const supabase = await createSupabaseServerClient({ timeoutMs: ACCOUNT_AUTH_TIMEOUT_MS });
  const request = await requestJson();
  try {
    await withLoginTransaction(async (tx) => {
      const rows = await tx.execute<{ result: string }>(
        sql`select app.password_recovery_claim(${session.accessToken}, ${session.homeTenantId}::uuid, ${request}::jsonb) as result`
      );
      if (rows[0]?.result !== "ok") throw new AccountRefusal({ ok: false, error: "recovery_link_invalid" });
      await setPassword(supabase, parsed.data.newPassword);
    });
  } catch (err) {
    if (err instanceof AccountRefusal) return refusalAnswer(session, err, AUDIT_ACTIONS.authPasswordResetCompleted);
    return toActionFailure(err, "password-reset");
  }
  await endOtherSessions(supabase);
  await sendSecurityEmail("passwordChanged", session.email);
  return { ok: true };
}

/** Every signed-in role, with or without a workspace. */
export async function changePasswordAction(currentPassword: string, newPassword: string, confirmPassword: string): Promise<ActionResult> {
  const guard = await guardAccountAction("auth.password_change", ["ok", "setup"]);
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const parsed = changePasswordSchema.safeParse({ currentPassword, newPassword, confirmPassword });
  if (!parsed.success) return invalidInput(parsed.error);

  const secondStepDone = session.mfa.state === "ok";
  const entry = { action: AUDIT_ACTIONS.authPasswordChanged, entityType: "auth_account", entityId: session.userId } as const;
  try {
    const wrong = await checkCurrentPassword(session, parsed.data.currentPassword, AUDIT_ACTIONS.authPasswordChanged);
    if (wrong) return wrong;
    const supabase = await createSupabaseServerClient({ timeoutMs: ACCOUNT_AUTH_TIMEOUT_MS });
    await accountChange({
      session,
      accessToken: session.accessToken,
      secondStepDone,
      entry: { ...entry, summary: "Sign-in details changed; other sessions ended" },
      effect: () => setPassword(supabase, parsed.data.newPassword),
    });
    await endOtherSessions(supabase);
  } catch (err) {
    if (err instanceof AccountRefusal) return refusalAnswer(session, err, AUDIT_ACTIONS.authPasswordChanged);
    return toActionFailure(err, "password-change");
  }
  await sendSecurityEmail("passwordChanged", session.email);
  return { ok: true };
}
