"use server";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { after } from "next/server";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logNonSessionAction } from "@/lib/audit/log-action";
import { accountChange, AccountRefusal, authServiceFailure, checkCurrentPassword, requestJson } from "@/lib/auth/account";
import { guardAccountAction, toActionFailure } from "@/lib/auth/guards";
import { changePasswordSchema, resetPasswordSchema } from "@/lib/auth/password-policy";
import { invalidInput } from "@/lib/catalog/action-helpers";
import { createRateLimiter } from "@/lib/crm/rate-limit";
import { withLoginTransaction } from "@/lib/db/pool";
import type { ActionFailure, ActionResult } from "@/lib/db/errors";
import { sendSecurityEmail } from "@/lib/email/security-email";
import { configuredAppOrigin } from "@/lib/logistics/routing";
import { ACCOUNT_AUTH_TIMEOUT_MS, createDetachedAuthClient, createSupabaseServerClient } from "@/lib/supabase/server";

const emailSchema = z.string().trim().toLowerCase().email().max(254);

const RESET_WINDOW_MS = 15 * 60_000;
const resetPerClient = createRateLimiter({ max: 10, windowMs: RESET_WINDOW_MS });
const resetPerEmail = createRateLimiter({ max: 3, windowMs: RESET_WINDOW_MS });

/**
 * Asks Supabase Auth to email a reset link. The answer is the same for every address and is given before Auth is asked, so
 * neither its text nor its timing tells whether an account exists.
 */
export async function requestPasswordResetAction(email: string): Promise<{ ok: true } | { ok: false; error: "invalid_input" }> {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) return { ok: false, error: "invalid_input" };
  const address = parsed.data;
  const emailHash = createHash("sha256").update(address).digest("hex");
  const client = await clientFingerprint();
  after(async () => {
    try {
      await sendResetLink(address, emailHash, client);
    } catch (err) {
      console.error("[auth] password reset request failed", err);
    }
  });
  return { ok: true };
}

async function sendResetLink(address: string, emailHash: string, client: string): Promise<void> {
  const allowed = resetPerClient.take(client) && resetPerEmail.take(emailHash);
  const suppressed = admitAnonymousAudit(`password_reset:${client}:${emailHash}`);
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

/** What Supabase Auth says about a new password. Throws, so the surrounding transaction rolls back. */
async function setPassword(supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>, password: string): Promise<void> {
  const { error } = await supabase.auth.updateUser({ password });
  if (!error) return;
  const known: Record<string, string> = { same_password: "password_same", weak_password: "password_weak" };
  const problem = error.code ? known[error.code] : undefined;
  if (problem) throw new AccountRefusal({ ok: false, error: "invalid_input", fieldErrors: { newPassword: [problem] } });
  const failure: ActionFailure | null = error.code === "insufficient_aal" ? { ok: false, error: "mfa_required", detail: "challenge" } : authServiceFailure(error);
  if (failure) throw new AccountRefusal(failure);
  throw error;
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
    if (err instanceof AccountRefusal) return err.failure;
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
    const wrong = await checkCurrentPassword(session, parsed.data.currentPassword);
    if (wrong) {
      if (wrong.error === "invalid_password") {
        await accountChange({ session, accessToken: session.accessToken, secondStepDone, entry: { ...entry, summary: "Change of sign-in details refused", status: "failed" } });
      }
      return wrong;
    }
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
    if (err instanceof AccountRefusal) return err.failure;
    return toActionFailure(err, "password-change");
  }
  await sendSecurityEmail("passwordChanged", session.email);
  return { ok: true };
}
