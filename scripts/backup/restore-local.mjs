#!/usr/bin/env node
/**
 * Practice restore into the LOCAL stack only. It can never write to the live project: the database is reached inside
 * the local Docker container and the files through a loopback address.
 *
 *   node scripts/backup/restore-local.mjs <file.omsbk>                   check that it opens and is complete
 *   node scripts/backup/restore-local.mjs <file.omsbk> --replace-local   REPLACE the local database with it
 *
 * The schema comes from supabase/migrations, so check out the version that was live when the backup was made.
 * Counts every restored table against the backup.
 */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createClient } from "@supabase/supabase-js";

import { assertLoopback, localStatus } from "../local-stack.mjs";
import { readArchive } from "./archive.mjs";
import { loadConfig, REPO } from "./config.mjs";

const [file, flag] = process.argv.slice(2);
if (!file || (flag && flag !== "--replace-local")) {
  console.error("usage: node scripts/backup/restore-local.mjs <file.omsbk> [--replace-local]");
  process.exit(2);
}
const { passphrase } = loadConfig({ needsSource: false });

const manifest = await readArchive(file, passphrase); // everything is verified before anything is replaced
const files = manifest.entries.filter((e) => e.name.startsWith("files/")).length;
console.log(`Backup of ${manifest.createdAt} (${manifest.source}) opens and is complete: database and ${files} uploaded files.`);
if (!flag) process.exit(0);

const status = localStatus();
assertLoopback("API_URL", status.API_URL);
assertLoopback("DB_URL", status.DB_URL);
const projectId = /"project_id":\s*"([^"]+)"/.exec(readFileSync(join(REPO, "supabase/config.jsonc"), "utf8"))[1];
const container = `supabase_db_${projectId}`;

function psql(...args) {
  const child = spawn("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "supabase_admin", "-d", "postgres", ...args], {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
  });
  child.stdin.on("error", () => {}); // psql stopped early: its exit code below says why
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`psql failed (${code})`))));
  });
  done.catch(() => {});
  return { stdin: child.stdin, done };
}
async function run(sql) {
  const p = psql("-At");
  p.stdin.end(sql);
  return p.done;
}

console.log("Rebuilding the local database from the migrations...");
execFileSync("npx", ["supabase", "db", "reset", "--local", "--no-seed"], { cwd: REPO, stdio: ["ignore", "ignore", "inherit"], shell: process.platform === "win32" });
// Rows that migrations and Supabase itself created are in the backup as well.
await run(`
  SET session_replication_role = replica;
  DO $$ DECLARE t text; BEGIN
    SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') INTO t FROM pg_tables
    WHERE schemaname IN ('public', 'app', 'auth', 'storage') AND (schemaname, tablename) NOT IN (('auth', 'schema_migrations'), ('storage', 'migrations'));
    EXECUTE 'TRUNCATE ' || t || ' CASCADE';
    DELETE FROM cron.job; DELETE FROM cron.job_run_details;
  END $$;`);

const expected = new Map();
const { storage } = createClient(status.API_URL, status.SECRET_KEY ?? status.SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
let copying = null;
let rest = "";
let uploads = 0;
/** Files uploaded while the backup ran: listed after the database was saved, so it has no row for them. */
let newer = 0;
/** Counts the rows of each COPY block while the dump passes through. */
function count(text) {
  const lines = (rest + text).split("\n");
  rest = lines.pop();
  for (const line of lines) {
    if (copying !== null) {
      if (line === "\\.") copying = null;
      else expected.set(copying, expected.get(copying) + 1);
    } else {
      const m = /^COPY ("[^"]+"\."[^"]+") /.exec(line);
      if (m) expected.set((copying = m[1]), 0);
    }
  }
}

let db = null;
async function closeDb() {
  if (!db) return;
  db.stdin.end();
  await db.done;
  db = null;
}
await readArchive(file, passphrase, async (name) => {
  await closeDb();
  if (name === "data.sql") {
    db = psql();
    return async (chunk) => {
      count(chunk.toString("latin1"));
      if (!db.stdin.write(chunk)) await Promise.race([once(db.stdin, "drain"), db.done]);
    };
  }
  if (!name.startsWith("files/")) return undefined;
  const { size } = manifest.entries.find((e) => e.name === name);
  const [, bucket, ...path] = name.split("/");
  const parts = [];
  let got = 0;
  const upload = async () => {
    const body = Buffer.concat(parts);
    const object = path.join("/");
    const found = JSON.parse(await run(`select coalesce(json_agg(metadata->>'mimetype'), '[]') from storage.objects where bucket_id = '${bucket.replaceAll("'", "''")}' and name = '${object.replaceAll("'", "''")}'`));
    const { error } = await storage.from(bucket).upload(object, body, { upsert: true, contentType: found[0] ?? "application/octet-stream" });
    if (error) throw new Error(`upload of ${name} failed: ${error.message}`);
    if (found.length === 0) newer += 1;
    uploads += 1;
  };
  if (size === 0) return void (await upload());
  return async (chunk) => {
    parts.push(chunk);
    got += chunk.length;
    if (got === size) await upload();
  };
});
await closeDb();

const wrong = [];
let rows = 0;
for (const [table, n] of expected) {
  const actual = Number(await run(`select count(*) from ${table}`));
  rows += actual;
  if (actual !== n + (table === '"storage"."objects"' ? newer : 0)) wrong.push(`${table}: ${actual} of ${n}`);
}
if (wrong.length || uploads !== files) throw new Error(`Restore is not complete: ${wrong.join(", ") || `${uploads} of ${files} files`}`);
console.log(`Restored and counted: ${expected.size} tables, ${rows} rows, ${uploads} uploaded files${newer ? ` (${newer} newer than the database copy)` : ""}. Sign in locally to look at it.`);
console.log("Afterwards run `npm run test:db` or `npx supabase db reset` to go back to the test data: this copy holds real customer data.");
