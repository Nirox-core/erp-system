#!/usr/bin/env node
/**
 * Daily backup of the LIVE database and uploaded files. Reads only; nothing is changed on Supabase.
 *
 *   node scripts/backup/run.mjs             back up now
 *   node scripts/backup/run.mjs --if-due    only if the last good one is over 20 hours old (scheduled task)
 *   node scripts/backup/run.mjs --local     the local stack instead, to try it out
 *
 * The dump streams straight into one encrypted file, is read back completely, and is copied to BACKUP_COPY_DIR.
 * Needs Docker Desktop running and `npx supabase login` + `npx supabase link` done once.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { createClient } from "@supabase/supabase-js";

import { localStatus } from "../local-stack.mjs";
import { readArchive, writeArchive } from "./archive.mjs";
import { ARCHIVE_DIR, archiveName, expiredArchives, HOME_DIR, loadConfig, REPO, STATUS_FILE } from "./config.mjs";

const HOUR = 3_600_000;
const ALERT_FILE = join(homedir(), "Desktop", "ERP BACKUP FAILED.txt");
const flags = new Set(process.argv.slice(2));
for (const f of flags) if (!["--if-due", "--local"].includes(f)) throw new Error(`unknown option ${f}`);
const local = flags.has("--local");

/** Standard output of `supabase db dump`, failing after the last byte if the command or its output is not complete. */
async function* dump(...args) {
  const child = spawn("npx", ["supabase", "db", "dump", "--agent", "no", ...(local ? [] : ["--remote"]), ...args], {
    cwd: REPO,
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
  let errors = "";
  child.stderr.on("data", (d) => (errors = (errors + d).slice(-4000)));
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  let tail = "";
  let size = 0;
  for await (const chunk of child.stdout) {
    size += chunk.length;
    tail = (tail + chunk.toString("latin1")).slice(-200);
    yield chunk;
  }
  const code = await exited;
  if (code !== 0) throw new Error(`supabase db dump ${args.join(" ")} failed (${code}). Is Docker Desktop running?\n${errors}`);
  // The CLI strips pg_dump's closing comment from schemas; the other two end with RESET ALL.
  const complete = args.length === 0 ? /;\s*$/ : /RESET ALL;\s*$/;
  if (size < 200 || !complete.test(tail)) throw new Error(`supabase db dump ${args.join(" ")} returned an incomplete dump`);
}

async function* listFiles(storage, bucket, prefix = "") {
  const LIMIT = 100;
  for (let offset = 0; ; offset += LIMIT) {
    const { data, error } = await storage.from(bucket).list(prefix, { limit: LIMIT, offset, sortBy: { column: "name", order: "asc" } });
    if (error) throw new Error(`listing ${bucket} failed: ${error.message}`);
    for (const item of data) {
      const path = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) yield* listFiles(storage, bucket, path);
      else yield path;
    }
    if (data.length < LIMIT) return;
  }
}

async function* entries(source) {
  yield { name: "roles.sql", content: dump("--role-only") };
  yield { name: "schema.sql", content: dump() };
  yield { name: "data.sql", content: dump("--data-only", "--use-copy") };
  const { storage } = createClient(source.url, source.key, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: buckets, error } = await storage.listBuckets();
  if (error) throw new Error(`listing buckets failed: ${error.message}`);
  for (const { id } of buckets) {
    for await (const path of listFiles(storage, id)) {
      const file = await storage.from(id).download(path);
      if (file.error) throw new Error(`download of a file in ${id} failed: ${file.error.message}`);
      yield { name: `files/${id}/${path}`, content: [Buffer.from(await file.data.arrayBuffer())] };
    }
  }
}

async function sha256(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function removeExpired(dir, keepDays) {
  for (const name of expiredArchives(await readdir(dir), Date.now(), keepDays)) await rm(join(dir, name));
}

async function lastSuccess() {
  try {
    return Date.parse(JSON.parse(await readFile(STATUS_FILE, "utf8")).finishedAt) || 0;
  } catch (err) {
    if (err.code === "ENOENT" || err instanceof SyntaxError) return 0;
    throw err;
  }
}

async function main() {
  const config = loadConfig();
  if (flags.has("--if-due") && Date.now() - (await lastSuccess()) < 20 * HOUR) {
    console.log("Last backup is recent enough. Nothing to do.");
    return;
  }
  const status = local ? localStatus() : null;
  const source = status ? { url: status.API_URL, key: status.SECRET_KEY ?? status.SERVICE_ROLE_KEY } : { url: config.supabaseUrl, key: config.supabaseKey };

  await mkdir(ARCHIVE_DIR, { recursive: true });
  const name = archiveName(new Date());
  const path = join(ARCHIVE_DIR, name);
  const partial = `${path}.partial`;
  let manifest;
  try {
    await writeArchive(partial, config.passphrase, entries(source), { createdAt: new Date().toISOString(), source: local ? "local" : "live" });
    // Read all of it back: an unreadable backup is worse than none, because nobody looks for another.
    manifest = await readArchive(partial, config.passphrase);
    await rename(partial, path);
  } catch (err) {
    await rm(partial, { force: true });
    throw err;
  }

  await stat(config.copyDir).catch(() => {
    throw new Error(`The backup was made (${path}), but its second copy was not: ${config.copyDir} is not available.`);
  });
  const copy = join(config.copyDir, name);
  await copyFile(path, `${copy}.partial`);
  if ((await sha256(path)) !== (await sha256(`${copy}.partial`))) {
    await rm(`${copy}.partial`, { force: true });
    throw new Error("The second copy does not match the backup.");
  }
  await rename(`${copy}.partial`, copy);

  await removeExpired(ARCHIVE_DIR, config.keepDays);
  await removeExpired(config.copyDir, config.keepDays);
  const files = manifest.entries.filter((e) => e.name.startsWith("files/")).length;
  if (!local) {
    await writeFile(STATUS_FILE, JSON.stringify({ finishedAt: new Date().toISOString(), name }));
    await rm(ALERT_FILE, { force: true });
  }
  console.log(`Backup done and checked: ${name} (${((await stat(path)).size / 1e6).toFixed(1)} MB, ${files} uploaded files). Second copy: ${copy}`);
}

try {
  await main();
} catch (err) {
  console.error(`Backup failed: ${err.message}`);
  // A scheduled task has no window. Say it where it is seen, once a day has really been missed.
  if (!local && (!flags.has("--if-due") || Date.now() - (await lastSuccess()) > 36 * HOUR)) {
    await mkdir(HOME_DIR, { recursive: true });
    await writeFile(ALERT_FILE, `${new Date().toLocaleString()}\r\nThe ERP backup did not work:\r\n${err.message}\r\n`).catch((e) =>
      console.error(`Could not write the notice on the desktop: ${e.message}`)
    );
  }
  process.exitCode = 1;
}
