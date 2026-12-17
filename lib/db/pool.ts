import "server-only";

import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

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

/** A transaction that has not entered a tenant context yet (still `app_login`). */
export type LoginTx = DbTx;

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
  await tx.execute(sql`set local role app_runtime`);
  // Bound waits on row / advisory locks so one stuck transaction cannot exhaust the 10-connection
  // pool; 55P03 / 57014 map to the retryable "conflict" error.
  await tx.execute(sql`select set_config('lock_timeout', '10s', true), set_config('statement_timeout', '30s', true)`);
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
  return getDb().transaction(async (tx) => {
    await enterTenantContext(tx, accessToken, tenantId);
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
  return getDb().transaction(async (tx) => fn(tx as LoginTx));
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
};

/** Memberships for the token's DB-verified user. Throws 28000 if the token is not valid. */
export async function bootstrapSession(accessToken: string): Promise<BootstrapRow[]> {
  await assertSafePoolRole();
  return getClient()<BootstrapRow[]>`select * from app.session_bootstrap(${accessToken})`;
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
