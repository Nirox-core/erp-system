import "server-only";

import postgres from "postgres";

import { getServerSessionContext } from "@/lib/auth/server";
import type { MfaState } from "@/lib/auth/sign-in-url";

import { withSessionTenant, type DbTx } from "./pool";

export {
  UnsafePoolRoleError,
  enterTenantContext,
  withLoginTransaction,
  withPlatformTransaction,
  withSessionTenant,
  withVerifiedTenant,
  schema,
  type DbClient,
  type DbTx,
  type LoginTx,
  type TenantTxSession,
} from "./pool";

export class NoTenantSessionError extends Error {
  /** The SQLSTATE Postgres would answer with, so callers treat both the same way (`session_invalid`, `mfa_required`). */
  readonly code: string | undefined;
  readonly detail: string | undefined;
  constructor(signedOut: boolean, mfa: MfaState = "ok") {
    super("No verified tenant session");
    this.name = "NoTenantSessionError";
    this.code = signedOut ? "28000" : mfa !== "ok" ? "OM096" : undefined;
    this.detail = mfa !== "ok" ? mfa : undefined;
  }
}

/**
 * Run `fn` inside a transaction scoped to the caller's verified tenant.
 * Tenant, user, and role are never parameters: the access token comes from the verified
 * cookie session and Postgres re-verifies it, checks membership, and derives the role.
 */
export async function withTenant<T>(fn: (tx: DbTx) => Promise<T>): Promise<T> {
  const session = await getServerSessionContext();
  const { userId, tenantId, accessToken, impersonationHash } = session;
  if (!userId || !tenantId || !accessToken) {
    throw new NoTenantSessionError(!userId, session.mfa.state);
  }
  return withSessionTenant({ accessToken, tenantId, impersonationHash }, fn);
}

/**
 * Platform (Super-Admin) check. Derived inside Postgres from the DB-verified access token
 * (`app.session_bootstrap`), never from a client-supplied user id.
 */
export async function isPlatformAdmin(): Promise<boolean> {
  const session = await getServerSessionContext();
  return session.isPlatformAdmin;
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

let auditWriterRoleCheck: Promise<void> | null = null;

async function checkAuditWriterRole(client: ReturnType<typeof postgres>): Promise<void> {
  const rows = await client<{ role: string; rolsuper: boolean; rolbypassrls: boolean }[]>`
    select current_user as role, r.rolsuper, r.rolbypassrls
      from pg_catalog.pg_roles r where r.rolname = current_user`;
  const role = rows[0];
  if (!role || role.role !== "audit_writer" || role.rolsuper || role.rolbypassrls) {
    throw new UnsafePoolRoleErrorForAudit(role?.role ?? "unknown");
  }
}

function assertAuditWriterRole(client: ReturnType<typeof postgres>): Promise<void> {
  if (!auditWriterRoleCheck) {
    auditWriterRoleCheck = checkAuditWriterRole(client).catch((err: unknown) => {
      auditWriterRoleCheck = null;
      throw err;
    });
  }
  return auditWriterRoleCheck;
}

let publicLink: ReturnType<typeof postgres> | null = null;
let publicLinkRoleCheck: Promise<void> | null = null;

/**
 * One transaction for an anonymous public-link request. Same restricted login as the audit writer
 * (audit_writer: no table privileges, no tenant context) on its own small pool, so link traffic
 * cannot starve failed-login auditing. Time limits keep a slow or locked request from holding it.
 */
export async function withPublicLinkDb<T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  if (!publicLink) {
    const connectionString = process.env.AUDIT_WRITER_DATABASE_URL;
    if (!connectionString) throw new Error("AUDIT_WRITER_DATABASE_URL is required for public quote links.");
    publicLink = postgres(connectionString, { max: 4, idle_timeout: 20, prepare: false });
  }
  const client = publicLink;
  publicLinkRoleCheck ??= checkAuditWriterRole(client).catch((err: unknown) => {
    publicLinkRoleCheck = null;
    throw err;
  });
  await publicLinkRoleCheck;
  const result = await client.begin(async (tx) => {
    await tx`select set_config('statement_timeout', '8000', true), set_config('lock_timeout', '4000', true)`;
    return fn(tx);
  });
  return result as T;
}

/** Closes the anonymous pools (tests, scripts). */
export async function closeAnonymousPools(): Promise<void> {
  await Promise.all([auditWriter?.end({ timeout: 5 }), publicLink?.end({ timeout: 5 })]);
  auditWriter = null;
  publicLink = null;
  auditWriterRoleCheck = null;
  publicLinkRoleCheck = null;
}

class UnsafePoolRoleErrorForAudit extends Error {
  constructor(role: string) {
    super(`AUDIT_WRITER_DATABASE_URL connects as "${role}", expected audit_writer.`);
    this.name = "UnsafePoolRoleError";
  }
}

/** Separate connection so a rolled-back tenant transaction cannot forge or erase the row. */
export async function writeNonSessionAudit(input: NonSessionAuditWrite): Promise<void> {
  const client = getAuditWriter();
  await assertAuditWriterRole(client);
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
        ${JSON.stringify(input.oldValues)}::text::jsonb,
        ${JSON.stringify(input.newValues)}::text::jsonb,
        ${JSON.stringify(input.metadata)}::text::jsonb,
        ${null}::uuid
      )`;
  });
}
