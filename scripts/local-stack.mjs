/** LOCAL ONLY helpers shared by the dev scripts. */
import { execFileSync } from "node:child_process";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function localStatus() {
  const raw = execFileSync("npx", ["supabase", "status", "-o", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    shell: process.platform === "win32",
  });
  return JSON.parse(raw.slice(raw.indexOf("{")));
}

export function assertLoopback(label, value) {
  const host = new URL(value).hostname;
  if (!LOOPBACK.has(host)) throw new Error(`${label} is not a loopback host (${host}); refusing to run.`);
}
