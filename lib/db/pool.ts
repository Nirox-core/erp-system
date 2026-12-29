import "server-only";

import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { unwrapQueryError } from "./query-error";
import * as schema from "./schema";

/**
 * Server-only Postgres pool (pooled DATABASE_URL as `app_login`, `prepare: false` for the
 * Supavisor transaction pooler on :6543). Never import in `"use client"` modules.
 *
 * Every tenant transaction starts with `app.set_request_context_jwt(access_token, tenant)`:
 * Postgres verifies the Supabase access token itself, binds it to a live auth session,
 * resolves the user, checks membership, and derives the role. The app never supplies a user
 * id or role. Then `SET LOCAL ROLE app_runtime` so RLS applies.
 */
let queryClient: ReturnType<typeof postgres> | null = null;
let dbInstance: PostgresJsDatabase<typeof schema> | null = null;

export function getClient(): ReturnType<typeof postgres> {
  if (!queryClient) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL is required for database access (server-only pooled Supabase URL)."
      );
    }
    queryClient = postgres(connectionString, {
      max: 10,
      idle_timeout: 20,
      prepare: false,
    });
  }
  return queryClient;
}

function getDb(): PostgresJsDatabase<typeof schema> {
  if (!dbInstance) {
    dbInstance = drizzle(getClient(), { schema });
  }
  return dbInstance;
}

export class UnsafePoolRoleError extends Error {
  constructor(role: string) {
    super(
      `DATABASE_URL connects as "${role}", which is SUPERUSER/BYPASSRLS or not app_login. ` +
        "Tenant isolation would be bypassable via RESET ROLE. Point DATABASE_URL at app_login " +
        "(see supabase/README.md); use MIGRATION_DATABASE_URL for privileged tooling."
    );
    this.name = "UnsafePoolRoleError";
  }
}

let poolRoleCheck: Promise<void> | null = null;

/**
 * Fail closed if the pool's session user could bypass RLS. `RESET ROLE` falls back to the
 * session user, so that user must be the non-privileged `app_login`. Checked once per process.
 */
export function assertSafePoolRole(): Promise<void> {
  if (!poolRoleCheck) {
    poolRoleCheck = (async () => {
      const rows = await getClient()<
        { role: string; rolsuper: boolean; rolbypassrls: boolean }[]
      >`select current_user as role, r.rolsuper, r.rolbypassrls
          from pg_catalog.pg_roles r where r.rolname = current_user`;
      const row = rows[0];
      if (!row || row.role !== "app_login" || row.rolsuper || row.rolbypassrls) {
        throw new UnsafePoolRoleError(row?.role ?? "unknown");
      }
    })().catch((err: unknown) => {
      poolRoleCheck = null;
      throw err;
    });
  }
  return poolRoleCheck;
}

export type DbClient = PostgresJsDatabase<typeof schema>;
export type DbTx = Parameters<Parameters<DbClient["transaction"]>[0]>[0];

/** The only way into Drizzle here: failures leave as the driver error, never with SQL or parameters attached. */
async function runTransaction<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
  try {
    return await getDb().transaction(fn);
  } catch (err) {
    throw unwrapQueryError(err);
  }
}

/** A transaction that has not entered a tenant context yet (still `app_login`). */
export type LoginTx = DbTx;

/**
 * Bound waits on row / advisory locks so one stuck transaction cannot exhaust the 10-connection
 * pool; 55P03 / 57014 map to the retryable "conflict" error.
 */
async function setTimeouts(tx: DbTx): Promise<void> {
  await tx.execute(sql`select set_config('lock_timeout', '10s', true), set_config('statement_timeout', '30s', true)`);
}

async function enterRuntimeRole(tx: DbTx): Promise<void> {
  await tx.execute(sql`set local role app_runtime`);
  await setTimeouts(tx);
}

/**
 * Enter a verified tenant context inside an open transaction. One-shot per transaction
 * (enforced in the DB). Throws 28000 for an invalid/revoked token, 42501 for non-members.
 */
export async function enterTenantContext(
  tx: DbTx,
  accessToken: string,
  tenantId: string
): Promise<string> {
  const rows = await tx.execute<{ role: string }>(
    sql`select app.set_request_context_jwt(${accessToken}, ${tenantId}::uuid) as role`
  );
  await enterRuntimeRole(tx);
  const role = rows[0]?.role;
  if (!role) throw new Error("Tenant context did not resolve a role");
  return role;
}

/**
 * Run `fn` in a transaction scoped to `tenantId` for the holder of `accessToken`.
 * Prefer `withTenant()` (session-derived); this form exists for flows that hold a fresh token
 * before cookies are readable (sign-in, workspace switch) and for integration tests.
 */
export async function withVerifiedTenant<T>(
  accessToken: string,
  tenantId: string,
  fn: (tx: DbTx) => Promise<T>
): Promise<T> {
  await assertSafePoolRole();
  return runTransaction(async (tx) => {
    await enterTenantContext(tx, accessToken, tenantId);
    return fn(tx);
  });
}

/** What a tenant transaction needs from the verified session. `impersonationHash` is server-only. */
export type TenantTxSession = { accessToken: string; tenantId: string; impersonationHash: string | null };

/**
 * Tenant transaction for a resolved session. While a platform admin impersonates, Postgres
 * re-validates the impersonation session (live, same login, same target) instead of a membership
 * and stamps every audit row. Throws OM083 once it is stopped or expired.
 */
export async function withSessionTenant<T>(session: TenantTxSession, fn: (tx: DbTx) => Promise<T>): Promise<T> {
  const { accessToken, tenantId, impersonationHash } = session;
  if (!impersonationHash) return withVerifiedTenant(accessToken, tenantId, fn);
  await assertSafePoolRole();
  return runTransaction(async (tx) => {
    await tx.execute(sql`select app.set_impersonation_context_jwt(${accessToken}, ${tenantId}::uuid, ${impersonationHash})`);
    await enterRuntimeRole(tx);
    return fn(tx);
  });
}

/**
 * Super-admin control plane. Postgres verifies the token and `platform_admins` before anything
 * runs; the role stays `app_login`, which can only call the guarded app.rpc_admin_* functions.
 * Throws 42501 for everyone else.
 */
export async function withPlatformTransaction<T>(accessToken: string, fn: (tx: DbTx) => Promise<T>): Promise<T> {
  await assertSafePoolRole();
  return runTransaction(async (tx) => {
    await tx.execute(sql`select app.set_platform_context_jwt(${accessToken})`);
    await setTimeouts(tx);
    return fn(tx);
  });
}

/**
 * Transaction as `app_login` with no tenant context: only token-authenticated RPCs
 * (onboarding, invitation acceptance) are executable here. Callers typically finish with
 * `enterTenantContext()` + `logAction()` so the audit row commits atomically.
 */
export async function withLoginTransaction<T>(fn: (tx: LoginTx) => Promise<T>): Promise<T> {
  await assertSafePoolRole();
  return runTransaction(async (tx) => fn(tx as LoginTx));
}

export type BootstrapRow = {
  user_id: string;
  email: string;
  full_name: string | null;
  is_platform_admin: boolean;
  tenant_id: string | null;
  tenant_name: string | null;
  tenant_slug: string | null;
  role: string | null;
  onboarding_completed: boolean | null;
  tenant_suspended: boolean | null;
  mfa_state: string;
  mfa_enrolled: boolean;
  mfa_role_required: boolean;
  password_recovery_only: boolean;
};

export type ImpersonationRow = {
  session_id: string;
  tenant_id: string;
  tenant_name: string;
  tenant_slug: string;
  onboarding_completed: boolean;
  expires_at: Date | string;
};

/** The live impersonation session behind a token hash for this exact login, or null. */
export async function resolveImpersonation(accessToken: string, sessionHash: string): Promise<ImpersonationRow | null> {
  await assertSafePoolRole();
  const rows = await getClient()<ImpersonationRow[]>`
    select * from app.session_impersonation(${accessToken}, ${sessionHash})`;
  return rows[0] ?? null;
}

/** Memberships for the token's DB-verified user. Throws 28000 if the token is not valid. */
export async function bootstrapSession(accessToken: string): Promise<BootstrapRow[]> {
  await assertSafePoolRole();
  return getClient()<BootstrapRow[]>`select * from app.session_bootstrap(${accessToken})`;
}

/**
 * Records real user activity for this login session and returns the inactivity limit in seconds.
 * Throws 28000 once the session is idle or gone. Background checks must never call this.
 */
export async function touchSession(accessToken: string): Promise<number> {
  await assertSafePoolRole();
  const rows = await getClient()<{ idle_seconds: number }[]>`select app.session_touch(${accessToken}) as idle_seconds`;
  const seconds = rows[0]?.idle_seconds;
  if (!seconds) throw new Error("session_touch returned no inactivity limit");
  return seconds;
}

export type IdleEnd = "ended" | "active" | "gone";

/**
 * Ends the session if Postgres agrees that it is idle, and records the sign-out in the same
 * transaction, once. `preferredTenantId` only picks the workspace log and must be one of the user's own.
 */
export async function endIdleSession(
  accessToken: string,
  preferredTenantId: string | null,
  request: { requestId: string | null; ip: string | null; userAgent: string | null }
): Promise<IdleEnd> {
  await assertSafePoolRole();
  const sql = getClient();
  const meta = { request_id: request.requestId, ip: request.ip, user_agent: request.userAgent?.slice(0, 500) ?? null };
  const rows = await sql<{ result: IdleEnd }[]>`
    select app.session_end_idle(${accessToken}, ${preferredTenantId}::uuid, ${JSON.stringify(meta)}::text::jsonb) as result`;
  return rows[0]?.result ?? "gone";
}

export type PendingInvitationRow = {
  invitation_id: string;
  tenant_name: string;
  role: string;
  expires_at: Date | string;
};

export async function listSessionInvitations(accessToken: string): Promise<PendingInvitationRow[]> {
  await assertSafePoolRole();
  return getClient()<PendingInvitationRow[]>`
    select * from app.session_invitations(${accessToken})`;
}

export { schema };
