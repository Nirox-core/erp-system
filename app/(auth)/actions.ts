"use server";

import { createHash } from "node:crypto";

import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logAction, logNonSessionAction, logSignInEvent } from "@/lib/audit/log-action";
import { releaseRateLimit, takeRateLimit, type RateLimitResult } from "@/lib/auth/rate-limit";
import { recordLogin } from "@/lib/auth/record-login";
import { ACTIVE_TENANT_COOKIE, getServerSessionContext } from "@/lib/auth/server";
import { withTenant } from "@/lib/db";
import { IMPERSONATION_COOKIE } from "@/lib/platform/impersonation-cookie";
import { endImpersonation } from "@/lib/platform/impersonation";
import { mfaUrl, NEXT_MAX_LENGTH, safeNext } from "@/lib/auth/sign-in-url";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type AuthFormState = {
  error?: "invalid_credentials" | "invalid_input" | "signup_failed" | "signup_closed" | "email_not_confirmed" | "audit_unavailable" | "auth_unavailable" | "rate_limited";
  /** With `rate_limited`: when the next try is accepted. */
  retryAfterSeconds?: number;
  info?: "check_email";
  fieldErrors?: Record<string, string[] | undefined>;
  /** Echoed back on failure so React 19's post-action form reset doesn't wipe them. Never the password. */
  values?: { email?: string; fullName?: string };
};

function echo(formData: FormData, ...keys: ("email" | "fullName")[]): AuthFormState["values"] {
  const out: NonNullable<AuthFormState["values"]> = {};
  for (const k of keys) {
    const v = formData.get(k);
    if (typeof v === "string") out[k] = v.slice(0, 254);
  }
  return out;
}

const emailSchema = z.string().trim().toLowerCase().email().max(254);

const signInSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
  next: z.string().max(NEXT_MAX_LENGTH).optional(),
});

const signUpSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: emailSchema,
  password: z.string().min(10).max(128),
});

function emailHash(email: string): string {
  return createHash("sha256").update(email).digest("hex");
}

/**
 * One row when the limit is reached, then at most one a minute. An account's row goes to its workspace and alerts its
 * owners. A client over its own limit is only in the platform log: the address typed last may have nothing to do with it.
 */
async function logSignInLimit(email: string, limit: RateLimitResult): Promise<void> {
  const fingerprint = await clientFingerprint();
  const byAccount = limit.limitedBy === "account";
  const suppressed = admitAnonymousAudit(`sign_in_limited:${byAccount ? emailHash(email) : fingerprint}`);
  if (suppressed === null && !limit.hitLimitNow) return;
  await logSignInEvent({
    email: byAccount ? email : null,
    action: AUDIT_ACTIONS.authSignInRateLimited,
    summary: "Too many sign-in attempts",
    status: "denied",
    metadata: {
      step: "sign_in",
      limited_by: limit.limitedBy,
      ...(byAccount ? { email_sha256: emailHash(email) } : {}),
      client_ref: fingerprint,
      suppressed_repeats: suppressed ?? 0,
    },
  });
}

export async function signInAction(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = signInSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
    next: formData.get("next") || undefined,
  });
  if (!parsed.success) {
    return { error: "invalid_input", fieldErrors: parsed.error.flatten().fieldErrors, values: echo(formData, "email") };
  }
  const { email, password, next } = parsed.data;

  let limit: RateLimitResult;
  try {
    limit = await takeRateLimit("sign_in", email);
    if (!limit.allowed) await logSignInLimit(email, limit);
  } catch (err) {
    // Fail closed: without the shared count, passwords could be guessed without a limit.
    console.error("[auth] sign-in limit unavailable", err);
    return { error: "audit_unavailable", values: echo(formData, "email") };
  }
  if (!limit.allowed) return { error: "rate_limited", retryAfterSeconds: limit.retryAfterSeconds, values: echo(formData, "email") };

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (isAuthRetryableFetchError(error)) {
    console.error("[auth] sign-in service did not answer", error.code ?? error.message);
    return { error: "auth_unavailable", values: echo(formData, "email") };
  }
  if (error || !data.session) {
    // Durable even though nothing else commits; the typed email is never stored, only a hash.
    // Coalesced per (client, email) window so brute-force attempts cannot flood audit_logs.
    const fingerprint = await clientFingerprint();
    const suppressed = admitAnonymousAudit(`login_failed:${fingerprint}:${emailHash(email)}`);
    if (suppressed !== null) {
      await logSignInEvent({
        email,
        action: AUDIT_ACTIONS.authLoginFailed,
        summary: "Sign-in failed",
        status: "failed",
        metadata: {
          email_sha256: emailHash(email),
          reason: error?.code ?? "no_session",
          client_ref: fingerprint,
          suppressed_repeats: suppressed,
        },
      });
    }
    // Supabase says this only after the password was right, so it tells a stranger nothing.
    const reason = error?.status === 429 ? "rate_limited" : error?.code === "email_not_confirmed" ? "email_not_confirmed" : "invalid_credentials";
    return { error: reason, values: echo(formData, "email") };
  }

  let login: Awaited<ReturnType<typeof recordLogin>>;
  try {
    login = await recordLogin(data.session.access_token, "password");
  } catch (err) {
    // Fail closed: no audit row, no session.
    console.error("[auth] sign-in audit write failed; revoking session", err);
    await supabase.auth.signOut();
    return { error: "audit_unavailable", values: echo(formData, "email") };
  }
  await releaseRateLimit("sign_in", email);
  if (login.mfa !== "ok") redirect(mfaUrl(login.mfa, next));
  redirect(safeNext(next) ?? (login.tenantId ? "/dashboard" : "/onboarding"));
}

export async function signUpAction(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = signUpSchema.safeParse({
    fullName: formData.get("fullName"),
    email: formData.get("email"),
    password: formData.get("password"),
  });
  if (!parsed.success) {
    return { error: "invalid_input", fieldErrors: parsed.error.flatten().fieldErrors, values: echo(formData, "email", "fullName") };
  }
  const { email, password, fullName } = parsed.data;
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: { data: { full_name: fullName } },
  });
  if (error) {
    const reason = error.status === 429 ? "rate_limited" : error.code === "signup_disabled" ? "signup_closed" : "signup_failed";
    return { error: reason, values: echo(formData, "email", "fullName") };
  }
  if (!data.session) {
    // Email confirmation required (production): nothing to log until they sign in.
    return { info: "check_email", values: echo(formData, "email") };
  }
  try {
    await recordLogin(data.session.access_token, "password");
  } catch (err) {
    console.error("[auth] sign-up audit write failed; revoking session", err);
    await supabase.auth.signOut();
    return { error: "audit_unavailable", values: echo(formData, "email", "fullName") };
  }
  redirect("/onboarding");
}

export type ResendResult = "sent" | "rate_limited" | "failed";

/**
 * Sends the confirmation email again. Works signed out, because an unconfirmed account cannot sign in. Limited per address
 * and per client here, and once more by Supabase Auth, which gives the same answer whether or not the address has an account waiting.
 */
export async function resendConfirmationAction(email: string): Promise<ResendResult> {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) return "failed";
  // All people share this server's address at Supabase Auth: one client must not use up the emails of the others.
  try {
    if (!(await takeRateLimit("resend_confirmation", parsed.data)).allowed) return "rate_limited";
  } catch (err) {
    console.error("[auth] limit for confirmation emails unavailable; nothing sent", err);
    return "failed";
  }
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.resend({ type: "signup", email: parsed.data });
  if (!error) return "sent";
  if (error.status === 429) return "rate_limited";
  console.error("[auth] confirmation email could not be sent again", error.code ?? error.message);
  return "failed";
}

export async function signOutAction(): Promise<void> {
  const session = await getServerSessionContext();
  const supported = Boolean(session.impersonation || session.impersonationEnded);
  try {
    if (supported && session.accessToken) {
      await endImpersonation(session.accessToken, "signed_out");
    }
    if (!supported && session.tenantId && session.accessToken) {
      await withTenant((tx) =>
        logAction(tx, {
          action: AUDIT_ACTIONS.authLogout,
          entityType: "auth_session",
          summary: "Signed out",
        })
      );
    } else if (session.userId) {
      await logNonSessionAction({
        actorType: "system",
        action: AUDIT_ACTIONS.authLogout,
        entityType: "auth_session",
        tenantId: session.homeTenantId,
        summary: session.homeTenantId ? "Signed out (second step pending)" : "Signed out (no workspace)",
        status: "success",
        metadata: { user_ref: session.userId },
      });
    }
  } catch (err) {
    // Signing out must never be blocked by the log; the failure is surfaced in server logs.
    console.error("[auth] sign-out audit write failed", err);
  }
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.signOut();
  if (error) console.error("[auth] sign-out failed", error.message);
  const cookieStore = await cookies();
  cookieStore.delete(ACTIVE_TENANT_COOKIE);
  cookieStore.delete(IMPERSONATION_COOKIE);
  redirect("/sign-in");
}
