import "server-only";

import postgres from "postgres";

import type { AiAllowlistedView } from "@/adapters/ai/types";
import { assertSafePoolRole, getClient, type TenantTxSession } from "@/lib/db/pool";

import { AI_ERROR_CODES, AiError } from "./errors";
import { roundDecimal, type AiCell, type AiColumnType, type AiResult } from "./result";
import { MAX_ROWS } from "./sql-guard";

/**
 * Runs guarded Copilot SQL as `ai_readonly`: SELECT on six views and nothing else. Every query is one
 * transaction: verify the login token and membership in Postgres -> SET LOCAL ROLE ai_readonly -> 5 s limit ->
 * check the views against the role -> READ ONLY -> query, capped at 200 rows.
 *
 * AI_READONLY_DATABASE_URL connects as `ai_login`, which has no other privileges. Without it, development may
 * use the app pool, which works only where app_login was granted ai_readonly (scripts/local-env.mjs with
 * AI_SINGLE_POOL=true). Production refuses to run without the dedicated login.
 */
const STATEMENT_TIMEOUT_MS = 5000;
const MAX_RESULT_BYTES = 500_000;

let client: ReturnType<typeof postgres> | null = null;
let roleCheck: Promise<void> | null = null;

async function aiClient(): Promise<ReturnType<typeof postgres>> {
  const url = process.env.AI_READONLY_DATABASE_URL;
  if (!url) {
    if (process.env.NODE_ENV === "production") {
      console.error("[ai] AI_READONLY_DATABASE_URL is not set; Copilot queries are refused");
      throw new AiError(AI_ERROR_CODES.liveNotEnabled, "analytics_database_missing");
    }
    await assertSafePoolRole();
    return getClient();
  }
  client ??= postgres(url, { max: 4, idle_timeout: 20, prepare: false });
  const c = client;
  roleCheck ??= (async () => {
    const rows = await c<{ role: string; rolsuper: boolean; rolbypassrls: boolean }[]>`
      select current_user as role, r.rolsuper, r.rolbypassrls from pg_catalog.pg_roles r where r.rolname = current_user`;
    const row = rows[0];
    if (!row || row.role !== "ai_login" || row.rolsuper || row.rolbypassrls) {
      throw new Error(`AI_READONLY_DATABASE_URL connects as "${row?.role ?? "unknown"}", expected ai_login.`);
    }
  })().catch((err: unknown) => {
    roleCheck = null;
    throw err;
  });
  await roleCheck;
  return c;
}

/** Closes the pool (tests, scripts). */
export async function closeAiPool(): Promise<void> {
  await client?.end({ timeout: 5 });
  client = null;
  roleCheck = null;
}

const NUMERIC_OIDS = new Set([20, 21, 23, 700, 701, 1700]);
const DATE_OID = 1082;
const DATE_OIDS = new Set([DATE_OID, 1114, 1184]);
const columnType = (oid: number): AiColumnType => (NUMERIC_OIDS.has(oid) ? "number" : DATE_OIDS.has(oid) ? "date" : oid === 16 ? "boolean" : "text");

function toCell(value: unknown, oid: number): AiCell {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return oid === DATE_OID ? value.toISOString().slice(0, 10) : value.toISOString();
  if (typeof value === "boolean") return value;
  const text = String(value);
  if (!NUMERIC_OIDS.has(oid)) return text;
  // Division leaves 16+ digits; four decimals is the precision money is stored with. NaN has no place in a chart.
  return /^-?\d+(\.\d+)?$/.test(text) ? roundDecimal(text, 4) : null;
}

/** SQLSTATEs a valid-looking query can still cause: bad casts, division by zero, type mismatch, timeout. */
const QUERY_FAULT = /^(22|42|54)|^57014$|^21000$/;

async function inReadOnly<T>(session: TenantTxSession, views: readonly AiAllowlistedView[], fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  const c = await aiClient();
  const result = await c.begin("read write", async (tx) => {
    if (session.impersonationHash) {
      await tx`select app.set_impersonation_context_jwt(${session.accessToken}, ${session.tenantId}::uuid, ${session.impersonationHash})`;
    } else {
      await tx`select app.set_request_context_jwt(${session.accessToken}, ${session.tenantId}::uuid)`;
    }
    try {
      await tx`set local role ai_readonly`;
    } catch (err) {
      if (err instanceof postgres.PostgresError && err.code === "42501") {
        console.error("[ai] this database login cannot use ai_readonly; set AI_READONLY_DATABASE_URL");
        throw new AiError(AI_ERROR_CODES.liveNotEnabled, "analytics_role_missing");
      }
      throw err;
    }
    await tx`select set_config('statement_timeout', ${`${STATEMENT_TIMEOUT_MS}ms`}, true), set_config('lock_timeout', '2000ms', true),
      set_config('search_path', '', true), set_config('timezone', 'UTC', true)`;
    await tx`select app.ai_assert_views(${[...views]}::text[])`;
    await tx`set transaction read only`;
    return fn(tx);
  });
  return result as T;
}

/** `sql` must be the reprinted output of guardSql, never raw model text. */
export async function runReadOnlyQuery(session: TenantTxSession, sql: string, views: readonly AiAllowlistedView[], limit: number): Promise<AiResult> {
  const cap = Math.min(limit, MAX_ROWS);
  return inReadOnly(session, views, async (tx) => {
    try {
      // A bound parameter forces the extended protocol, which refuses more than one statement.
      const raw = await tx.unsafe(`select * from (${sql}) as q limit $1`, [cap]).values();
      const meta = raw.columns ?? [];
      const columns = meta.map((c) => ({ name: c.name, type: columnType(c.type) }));
      const rows: AiCell[][] = [];
      let bytes = 0;
      for (const row of raw) {
        const cells = (row as unknown[]).map((v, i) => toCell(v, meta[i].type));
        bytes += Buffer.byteLength(JSON.stringify(cells));
        if (bytes > MAX_RESULT_BYTES) break;
        rows.push(cells);
      }
      return { columns, rows, truncated: rows.length < raw.length || raw.length === cap };
    } catch (err) {
      if (err instanceof postgres.PostgresError && QUERY_FAULT.test(err.code)) {
        // The guard only prints allowlisted views, so Postgres refusing a relation means the two layers disagree.
        if (err.code === "42501") console.error("[ai] ai_readonly was refused access inside a guarded query; check migration 026 grants");
        throw new AiError(AI_ERROR_CODES.sqlRejected, err.code === "57014" ? "timeout" : "query_failed", `SQLSTATE ${err.code}`);
      }
      throw err;
    }
  });
}
