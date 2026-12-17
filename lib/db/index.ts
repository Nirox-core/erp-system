import "server-only";

import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { getServerSessionContext } from "@/lib/auth/server";

import * as schema from "./schema";

/**
 * Server-only Postgres pool (pooled DATABASE_URL). Never import in `"use client"` modules.
 *
 * Tenant-scoped access goes exclusively through `withTenant()`, which opens a transaction,
 * sets transaction-local tenant context from the verified server session, then drops to the
 * non-BYPASSRLS `app_runtime` role so RLS policies are enforced.
 */
let queryClient: ReturnType<typeof postgres> | null = null;
let dbInstance: PostgresJsDatabase<typeof schema> | null = null;

function getClient(): ReturnType<typeof postgres> {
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
 * Fail closed if the pool's session user could bypass RLS. `withTenant()` relies on
 * `SET LOCAL ROLE app_runtime`; any `RESET ROLE` falls back to the session user, so that user
 * must be the non-privileged `app_login`. Checked once per process; a failure is retried.
 */
function assertSafePoolRole(): Promise<void> {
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

export class NoTenantSessionError extends Error {
  constructor() {
    super("No verified tenant session");
    this.name = "NoTenantSessionError";
  }
}

/**
 * Run `fn` inside a transaction scoped to the caller's verified tenant.
 * Tenant and role are never accepted as parameters — they come from the server session only.
 */
export async function withTenant<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
  const session = await getServerSessionContext();
  if (!session.userId || !session.tenantId) {
    throw new NoTenantSessionError();
  }
  const { userId, tenantId } = session;
  await assertSafePoolRole();

  return getDb().transaction(async (tx) => {
    // Context is set by the login role first; app_runtime has no EXECUTE on set_request_context.
    // The DB verifies (user, tenant) membership and derives the role itself — the app never
    // supplies a role. Throws 42501 when the user has no active membership in the tenant.
    await tx.execute(
      sql`select app.set_request_context(${userId}::uuid, ${tenantId}::uuid)`
    );
    await tx.execute(sql`set local role app_runtime`);
    return fn(tx);
  });
}

/**
 * Platform (Super-Admin) check for the verified session user. Runs as `app_login`, which holds
 * EXECUTE on the definer helper but no table rights; `platform_admins` is never tenant-readable.
 */
export async function isPlatformAdmin(): Promise<boolean> {
  const session = await getServerSessionContext();
  if (!session.userId) return false;
  await assertSafePoolRole();
  const rows = await getClient()<{ ok: boolean }[]>`
    select app.is_platform_admin(${session.userId}::uuid) as ok`;
  return rows[0]?.ok === true;
}

export type NonSessionAuditWrite = {
  actorType: "system" | "webhook" | "public_link";
  action: string;
  entityType: string;
  entityId: string | null;
  tenantId: string | null;
  summary: string;
  status: "success" | "denied" | "failed";
  oldValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  metadata: Record<string, unknown>;
  actorUserId: string | null;
};

let auditWriter: ReturnType<typeof postgres> | null = null;

function getAuditWriter(): ReturnType<typeof postgres> {
  if (!auditWriter) {
    const connectionString = process.env.AUDIT_WRITER_DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        "AUDIT_WRITER_DATABASE_URL is required for non-session audit writes. " +
          "It must connect as audit_writer, not app_login."
      );
    }
    auditWriter = postgres(connectionString, {
      max: 2,
      idle_timeout: 20,
      prepare: false,
    });
  }
  return auditWriter;
}

/** Separate connection so a rolled-back tenant transaction cannot forge or erase the row. */
export async function writeNonSessionAudit(input: NonSessionAuditWrite): Promise<void> {
  const client = getAuditWriter();
  const rows = await client<{ role: string; rolsuper: boolean; rolbypassrls: boolean }[]>`
    select current_user as role, r.rolsuper, r.rolbypassrls
      from pg_catalog.pg_roles r where r.rolname = current_user`;
  const role = rows[0];
  if (!role || role.role !== "audit_writer" || role.rolsuper || role.rolbypassrls) {
    throw new UnsafePoolRoleError(role?.role ?? "unknown");
  }
  if (input.actorUserId) {
    throw new Error("Non-session audit cannot set an actor.");
  }
  await client.begin(async (tx) => {
    await tx`
      select app.audit_log_nonsession(
        ${input.actorType},
        ${input.action},
        ${input.entityType},
        ${input.entityId},
        ${input.tenantId}::uuid,
        ${input.summary},
        ${input.status},
        ${JSON.stringify(input.oldValues)}::jsonb,
        ${JSON.stringify(input.newValues)}::jsonb,
        ${JSON.stringify(input.metadata)}::jsonb,
        ${null}::uuid
      )`;
  });
}

export { schema };
