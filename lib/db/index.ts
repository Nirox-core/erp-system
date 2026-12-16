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
  if (!session.tenantId || !session.role) {
    throw new NoTenantSessionError();
  }
  const { tenantId, role } = session;

  return getDb().transaction(async (tx) => {
    // Context is set by the login role first; app_runtime has no EXECUTE on set_request_context.
    await tx.execute(sql`select app.set_request_context(${tenantId}::uuid, ${role})`);
    await tx.execute(sql`set local role app_runtime`);
    return fn(tx);
  });
}

export { schema };
