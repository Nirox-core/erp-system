"use server";

import { createHash } from "node:crypto";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit, clientFingerprint } from "@/lib/audit/anon-limiter";
import { logAction, logNonSessionAction } from "@/lib/audit/log-action";
import {
  ACTIVE_TENANT_COOKIE,
  activeTenantCookieOptions,
  getServerSessionContext,
  membershipsFromRows,
  pickActiveMembership,
} from "@/lib/auth/server";
import { bootstrapSession, withVerifiedTenant } from "@/lib/db/pool";
import { withTenant } from "@/lib/db";
import { IMPERSONATION_COOKIE } from "@/lib/platform/impersonation-cookie";
import { endImpersonation } from "@/lib/platform/impersonation";
import { NEXT_MAX_LENGTH, safeNext } from "@/lib/auth/sign-in-url";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type AuthFormState = {
  error?: "invalid_credentials" | "invalid_input" | "signup_failed" | "signup_closed" | "email_not_confirmed" | "audit_unavailable" | "rate_limited";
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
 * Records `auth.login` for a fresh token. Inside the active tenant's transaction when the user
 * has one (actor-bound row); otherwise via audit_writer with no actor.
 */
async function recordLogin(accessToken: string): Promise<string | null> {
  const rows = await bootstrapSession(accessToken);
  const cookieStore = await cookies();
  const active = pickActiveMembership(
    membershipsFromRows(rows),
    cookieStore.get(ACTIVE_TENANT_COOKIE)?.value
  );
  if (active) {
    await withVerifiedTenant(accessToken, active.tenantId, (tx) =>
      logAction(tx, {
        action: AUDIT_ACTIONS.authLogin,
        entityType: "auth_session",
        summary: "Signed in",
      })
    );
    cookieStore.set(ACTIVE_TENANT_COOKIE, active.tenantId, activeTenantCookieOptions);
    return active.tenantId;
  }
  await logNonSessionAction({
    actorType: "system",
    action: AUDIT_ACTIONS.authLogin,
    entityType: "auth_session",
    summary: "Signed in (no workspace yet)",
    status: "success",
    metadata: { user_ref: rows[0]?.user_id ?? null },
  });
  return null;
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

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error || !data.session) {
    // Durable even though nothing else commits; the typed email is never stored, only a hash.
    // Coalesced per (client, email) window so brute-force attempts cannot flood audit_logs.
    const fingerprint = await clientFingerprint();
    const suppressed = admitAnonymousAudit(`login_failed:${fingerprint}:${emailHash(email)}`);
    if (suppressed !== null) {
      await logNonSessionAction({
        actorType: "system",
        action: AUDIT_ACTIONS.authLoginFailed,
        entityType: "auth_session",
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

  let tenantId: string | null;
  try {
    tenantId = await recordLogin(data.session.access_token);
  } catch (err) {
    // Fail closed: no audit row, no session.
    console.error("[auth] sign-in audit write failed; revoking session", err);
    await supabase.auth.signOut();
    return { error: "audit_unavailable", values: echo(formData, "email") };
  }
  redirect(safeNext(next) ?? (tenantId ? "/dashboard" : "/onboarding"));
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
    await recordLogin(data.session.access_token);
  } catch (err) {
    console.error("[auth] sign-up audit write failed; revoking session", err);
    await supabase.auth.signOut();
    return { error: "audit_unavailable", values: echo(formData, "email", "fullName") };
  }
  redirect("/onboarding");
}

export type ResendResult = "sent" | "rate_limited" | "failed";

/**
 * Sends the confirmation email again. Works signed out, because an unconfirmed account cannot sign in. Supabase Auth
 * limits how often, and gives the same answer whether or not the address has an account waiting.
 */
export async function resendConfirmationAction(email: string): Promise<ResendResult> {
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) return "failed";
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
        summary: "Signed out (no workspace)",
        status: "success",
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
