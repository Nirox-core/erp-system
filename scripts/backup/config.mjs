/** Backup settings live outside the repository, in the user's own folder: ~/.oms-backup/backup.env */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

export const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const HOME_DIR = process.env.OMS_BACKUP_HOME ?? join(homedir(), ".oms-backup");
export const CONFIG_FILE = join(HOME_DIR, "backup.env");
export const ARCHIVE_DIR = join(HOME_DIR, "archive");
export const STATUS_FILE = join(HOME_DIR, "last-success.json");

const FILE_NAME = /^oms-backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.omsbk$/;

export function archiveName(date) {
  return `oms-backup-${date.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}.omsbk`;
}

/** A `--local` trial. Never listed by the functions below, so trials cannot push live backups out of the newest seven. */
export function trialName(date) {
  return archiveName(date).replace("oms-backup-", "oms-trial-");
}

/** Date in the file name, or null for anything this script did not create. */
export function archiveDate(name) {
  const m = FILE_NAME.exec(name);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null;
}

/** Older than `keepDays`, except that the newest `keepAtLeast` always stay. Other files are never listed. */
export function expiredArchives(names, now, keepDays, keepAtLeast = 7) {
  return names
    .map((name) => ({ name, date: archiveDate(name) }))
    .filter((f) => f.date)
    .sort((a, b) => b.date - a.date)
    .slice(keepAtLeast)
    .filter((f) => now - f.date > keepDays * 86_400_000)
    .map((f) => f.name);
}

/** Unfinished files of a run that was stopped (a run may take one hour at most). */
export function abandonedPartials(names, now) {
  return names.filter((name) => {
    const date = name.endsWith(".partial") ? archiveDate(name.slice(0, -".partial".length)) : null;
    return date !== null && now - date > 3 * 3_600_000;
  });
}

const inside = (dir, parent) => {
  const rel = relative(parent, dir);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

export function loadConfig({ needsSource = true } = {}) {
  let text;
  try {
    text = readFileSync(CONFIG_FILE, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    throw new Error(`No settings yet. Copy scripts/backup/backup.env.example to ${CONFIG_FILE} and fill it in.`);
  }
  const env = parseEnv(text.replace(/^\uFEFF/, ""));
  const passphrase = env.BACKUP_PASSPHRASE ?? "";
  if (passphrase.length < 20) throw new Error("BACKUP_PASSPHRASE needs at least 20 characters. Keep a copy of it away from this computer.");
  const copyDir = env.BACKUP_COPY_DIR ? resolve(env.BACKUP_COPY_DIR) : null;
  if (needsSource) {
    if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY are needed to save the uploaded files.");
    if (!copyDir) throw new Error("BACKUP_COPY_DIR is not set: every backup needs a second copy away from this computer.");
    if (inside(copyDir, REPO) || inside(copyDir, HOME_DIR)) throw new Error("BACKUP_COPY_DIR must be somewhere else: a synced cloud folder or a USB drive.");
  }
  const keepDays = Number(env.BACKUP_KEEP_DAYS || 30);
  if (!Number.isInteger(keepDays) || keepDays < 7) throw new Error("BACKUP_KEEP_DAYS must be a whole number, 7 or more.");
  return { passphrase, copyDir, keepDays, supabaseUrl: env.SUPABASE_URL, supabaseKey: env.SUPABASE_SECRET_KEY };
}
