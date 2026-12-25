import "server-only";

import { isAuthRetryableFetchError, type AuthError } from "@supabase/supabase-js";
import { sql } from "drizzle-orm";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { admitAnonymousAudit } from "@/lib/audit/anon-limiter";
import { logAction, logNonSessionAction, type LogActionInput } from "@/lib/audit/log-action";
import { requestMeta } from "@/lib/audit/request-meta";
import type { AccountSession } from "@/lib/auth/guards";
import { enterTenantContext, withLoginTransaction, type DbTx } from "@/lib/db/pool";
import type { ActionFailure } from "@/lib/db/errors";
import { createDetachedAuthClient } from "@/lib/supabase/server";

/** An expected refusal inside an account transaction: rolls it back and becomes the action's answer. */
export class AccountRefusal extends Error {
  readonly failure: ActionFailure;
  constructor(failure: ActionFailure) {
    super(`Account change refused: ${failure.error}`);
    this.name = "AccountRefusal";
    this.failure = failure;
  }
}

/** Outage and rate limit at Supabase Auth; null for an answer the caller has to read itself. */
export function authServiceFailure(error: AuthError): ActionFailure | null {
  if (isAuthRetryableFetchError(error)) return { ok: false, error: "auth_unavailable" };
  return error.status === 429 ? { ok: false, error: "rate_limited" } : null;
}

type AccountChange = {
  session: AccountSession;
  /** The newest token: after a code was checked, the one that carries the second step. */
  accessToken: string;
  /** False while the second step is missing: the workspace cannot be entered, so the row is written without an actor. */
  secondStepDone: boolean;
  entry: LogActionInput;
  /** Database part, before the workspace is entered. */
  store?: (tx: DbTx) => Promise<void>;
  /** Supabase Auth part. Runs last: a failure rolls back the database part and the audit row. */
  effect?: () => Promise<void>;
};

/** One change to the person's own login: database rows, audit row and the call to Supabase Auth succeed or fail together. */
export async function accountChange({ session, accessToken, secondStepDone, entry, store, effect }: AccountChange): Promise<void> {
  const tenantId = secondStepDone ? session.homeTenantId : null;
  await withLoginTransaction(async (tx) => {
    await store?.(tx);
    if (tenantId) {
      await enterTenantContext(tx, accessToken, tenantId);
      await logAction(tx, entry);
    }
    await effect?.();
    if (!tenantId) await logAccountEvent(session, entry);
  });
}

/** An event of a login that is in no workspace right now. Durable on its own connection. */
export async function logAccountEvent(session: AccountSession, entry: LogActionInput): Promise<void> {
  await logNonSessionAction({
    ...entry,
    actorType: "system",
    tenantId: session.homeTenantId,
    status: entry.status ?? "success",
    metadata: { ...entry.metadata, user_ref: session.userId },
  });
}

type AttemptKind = "code" | "password";

/** Counted in Postgres and committed before anything is checked, so parallel requests and other instances cannot get around it. */
export async function takeAttempt(accessToken: string, kind: AttemptKind): Promise<boolean> {
  return withLoginTransaction(async (tx) => {
    const rows = await tx.execute<{ allowed: boolean }>(sql`select app.auth_attempt_take(${accessToken}, ${kind}) as allowed`);
    return rows[0]?.allowed === true;
  });
}

/** The answer after 10 wrong tries. Logged at most once a minute, which also alerts the person and the workspace owners. */
export async function attemptsUsedUp(session: AccountSession, step: AttemptKind | "recovery_code"): Promise<ActionFailure> {
  const suppressed = admitAnonymousAudit(`attempts:${session.userId}:${step}`);
  if (suppressed !== null) {
    await logAccountEvent(session, {
      action: AUDIT_ACTIONS.authSignInRateLimited,
      entityType: "auth_account",
      entityId: session.userId,
      summary: "Too many wrong tries",
      status: "denied",
      metadata: { step, suppressed_repeats: suppressed },
    });
  }
  return { ok: false, error: "rate_limited" };
}

export async function clearAttempts(accessToken: string, kind: AttemptKind): Promise<void> {
  await withLoginTransaction((tx) => tx.execute(sql`select app.auth_attempt_clear(${accessToken}, ${kind})`));
}

/** Request details in the shape the account functions in Postgres log. */
export async function requestJson(): Promise<string> {
  const meta = await requestMeta();
  return JSON.stringify({ request_id: meta.requestId, ip: meta.ip, user_agent: meta.userAgent?.slice(0, 500) ?? null });
}

/**
 * Checks the current password with a sign-in of its own that never touches this browser's cookies. Null = correct.
 * Every wrong one is counted, and logged as a failed attempt at `action`.
 */
export async function checkCurrentPassword(session: AccountSession, password: string, action: LogActionInput["action"]): Promise<ActionFailure | null> {
  if (!session.email) return { ok: false, error: "session_invalid" };
  if (!(await takeAttempt(session.accessToken, "password"))) return attemptsUsedUp(session, "password");
  const auth = createDetachedAuthClient().auth;
  const { data, error } = await auth.signInWithPassword({ email: session.email, password });
  if (error || !data.session) {
    const service = error && authServiceFailure(error);
    if (service) return service;
    await logAccountEvent(session, { action, entityType: "auth_account", entityId: session.userId, summary: "Current sign-in details refused", status: "failed" });
    return { ok: false, error: "invalid_password", fieldErrors: { currentPassword: ["password_incorrect"] } };
  }
  const { error: signOutError } = await auth.signOut({ scope: "local" });
  if (signOutError) console.error("[account] the session of a password check could not be closed", signOutError.code ?? signOutError.message);
  await clearAttempts(session.accessToken, "password");
  return null;
}
