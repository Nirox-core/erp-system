#!/usr/bin/env node
/**
 * LOCAL ONLY. Runs a command against the local Supabase stack (`supabase start`) with the
 * three-role database setup wired up:
 *   DATABASE_URL              -> app_login      (NOBYPASSRLS, request context via JWT)
 *   AUDIT_WRITER_DATABASE_URL -> audit_writer   (non-session audit rows only)
 *   SYNC_WORKER_DATABASE_URL  -> sync_worker    (marketplace queue worker functions only)
 *   AI_READONLY_DATABASE_URL  -> ai_login       (Copilot: SELECT on six views via ai_readonly)
 * With AI_SINGLE_POOL=true the last URL is left out and app_login is granted ai_readonly instead, to try
 * the single-pool fallback. AI_PROVIDER defaults to the sandbox simulator.
 *   MIGRATION_DATABASE_URL    -> postgres       (migrations / Drizzle Kit only)
 * `supabase db reset` wipes login passwords, so this (re)sets deterministic local-only
 * passwords derived from the local stack's JWT secret. Refuses any non-loopback host.
 *
 * Usage: node scripts/local-env.mjs <command> [...args]
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

import postgres from "postgres";

import { assertLoopback, localStatus } from "./local-stack.mjs";

function withCredentials(dbUrl, user, password) {
  const url = new URL(dbUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

/**
 * Docker Desktop's port proxy on Windows drops the first connects after an idle spell, and postgres.js then
 * waits 30 s. Short throwaway connects wake it; three in a row must succeed.
 */
export async function wakeDatabase(dbUrl) {
  for (let good = 0, attempt = 1; good < 3; attempt++) {
    const probe = postgres(dbUrl, { max: 1, prepare: false, connect_timeout: 2, onnotice: () => {} });
    try {
      await probe`select 1`;
      good++;
    } catch (err) {
      if (attempt >= 15) throw err;
      good = 0;
    } finally {
      await probe.end({ timeout: 1 });
    }
  }
}

export async function prepareLocalEnv() {
  const status = localStatus();
  assertLoopback("API_URL", status.API_URL);
  assertLoopback("DB_URL", status.DB_URL);

  const derive = (role) =>
    createHash("sha256").update(`local-dev:${role}:${status.JWT_SECRET}`).digest("hex").slice(0, 32);
  const appPassword = derive("app_login");
  const auditPassword = derive("audit_writer");
  const syncPassword = derive("sync_worker");
  const aiPassword = derive("ai_login");
  const singlePool = process.env.AI_SINGLE_POOL === "true";

  await wakeDatabase(status.DB_URL);
  const admin = postgres(status.DB_URL, { max: 1, prepare: false, onnotice: () => {} });
  try {
    // Identifiers are fixed; passwords are hex, so quoting via format() is sufficient.
    await admin.unsafe(`select format('alter role app_login password %L', $1::text)`, [appPassword]).then(
      async ([{ format }]) => admin.unsafe(format)
    );
    await admin.unsafe(`select format('alter role audit_writer password %L', $1::text)`, [auditPassword]).then(
      async ([{ format }]) => admin.unsafe(format)
    );
    await admin.unsafe(`select format('alter role sync_worker password %L', $1::text)`, [syncPassword]).then(
      async ([{ format }]) => admin.unsafe(format)
    );
    await admin.unsafe(`select format('alter role ai_login password %L', $1::text)`, [aiPassword]).then(
      async ([{ format }]) => admin.unsafe(format)
    );
    await admin.unsafe(singlePool ? "grant ai_readonly to app_login with inherit false, set true" : "revoke ai_readonly from app_login");
  } finally {
    await admin.end();
  }

  return {
    DATABASE_URL: withCredentials(status.DB_URL, "app_login", appPassword),
    AUDIT_WRITER_DATABASE_URL: withCredentials(status.DB_URL, "audit_writer", auditPassword),
    SYNC_WORKER_DATABASE_URL: withCredentials(status.DB_URL, "sync_worker", syncPassword),
    // "" and not absent: a value inherited from the shell must not win in single-pool mode.
    AI_READONLY_DATABASE_URL: singlePool ? "" : withCredentials(status.DB_URL, "ai_login", aiPassword),
    AI_PROVIDER: process.env.AI_PROVIDER ?? "sandbox",
    MIGRATION_DATABASE_URL: status.DB_URL,
    // Local-only key material derived from the local stack secret (never used outside loopback).
    CREDENTIALS_ENCRYPTION_KEY: createHash("sha256").update(`local-dev:credentials:${status.JWT_SECRET}`).digest("base64"),
    CREDENTIALS_ENCRYPTION_KEY_VERSION: "1",
    SYNC_WORKER_SECRET: createHash("sha256").update(`local-dev:sync-worker:${status.JWT_SECRET}`).digest("hex"),
    SUPABASE_URL: status.API_URL,
    SUPABASE_PUBLISHABLE_KEY: status.PUBLISHABLE_KEY ?? status.ANON_KEY,
    SUPABASE_SECRET_KEY: status.SECRET_KEY ?? status.SERVICE_ROLE_KEY,
    BILLING_MODE: "sandbox",
    EMAIL_OTP_SECRET: createHash("sha256").update(`local-dev:email-otp:${status.JWT_SECRET}`).digest("hex"),
  };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) {
    console.error("usage: node scripts/local-env.mjs <command> [...args]");
    process.exit(2);
  }
  const env = { ...process.env, ...(await prepareLocalEnv()) };
  const child = spawn(cmd, args, { env, stdio: "inherit", shell: process.platform === "win32" });
  child.on("exit", (code) => process.exit(code ?? 1));
}
