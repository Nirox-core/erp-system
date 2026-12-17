#!/usr/bin/env node
/**
 * LOCAL ONLY. Runs a command against the local Supabase stack (`supabase start`) with the
 * three-role database setup wired up:
 *   DATABASE_URL              -> app_login      (NOBYPASSRLS, request context via JWT)
 *   AUDIT_WRITER_DATABASE_URL -> audit_writer   (non-session audit rows only)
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

export async function prepareLocalEnv() {
  const status = localStatus();
  assertLoopback("API_URL", status.API_URL);
  assertLoopback("DB_URL", status.DB_URL);

  const derive = (role) =>
    createHash("sha256").update(`local-dev:${role}:${status.JWT_SECRET}`).digest("hex").slice(0, 32);
  const appPassword = derive("app_login");
  const auditPassword = derive("audit_writer");

  const admin = postgres(status.DB_URL, { max: 1, prepare: false, onnotice: () => {} });
  try {
    // Identifiers are fixed; passwords are hex, so quoting via format() is sufficient.
    await admin.unsafe(`select format('alter role app_login password %L', $1::text)`, [appPassword]).then(
      async ([{ format }]) => admin.unsafe(format)
    );
    await admin.unsafe(`select format('alter role audit_writer password %L', $1::text)`, [auditPassword]).then(
      async ([{ format }]) => admin.unsafe(format)
    );
  } finally {
    await admin.end();
  }

  return {
    DATABASE_URL: withCredentials(status.DB_URL, "app_login", appPassword),
    AUDIT_WRITER_DATABASE_URL: withCredentials(status.DB_URL, "audit_writer", auditPassword),
    MIGRATION_DATABASE_URL: status.DB_URL,
    SUPABASE_URL: status.API_URL,
    SUPABASE_PUBLISHABLE_KEY: status.PUBLISHABLE_KEY ?? status.ANON_KEY,
    SUPABASE_SECRET_KEY: status.SECRET_KEY ?? status.SERVICE_ROLE_KEY,
    BILLING_MODE: "sandbox",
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
