#!/usr/bin/env node
/**
 * LOCAL ONLY. Prints the latest emailed login verification code (tmp/email-otp-dev.json) or a dev TOTP code.
 * Usage: npm run dev:code [admin|ops|...]
 */
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DEV_USERS, devTotpSecret } from "./dev-users.mjs";
import { assertLoopback, localStatus } from "./local-stack.mjs";
import { totp } from "./totp.ts";

const key = process.argv[2] ?? "admin";
const user = DEV_USERS.find((u) => u.key === key);
if (!user) {
  console.error(`Unknown dev user "${key}".`);
  process.exit(2);
}

const capturePath = path.join(process.cwd(), "tmp", "email-otp-dev.json");
try {
  const raw = await readFile(capturePath, "utf8");
  const parsed = JSON.parse(raw);
  if (parsed?.code) {
    console.log(`${user.email}: email code ${parsed.code} (captured ${parsed.at ?? "unknown"})`);
    process.exit(0);
  }
} catch {
  // fall through to TOTP
}

if (user.totp) {
  const status = localStatus();
  assertLoopback("API_URL", status.API_URL);
  console.log(`${user.email}: ${totp(devTotpSecret(status, key))} (TOTP, valid for ${30 - (Math.floor(Date.now() / 1000) % 30)} s)`);
  process.exit(0);
}

console.error(`No email code in ${capturePath} and no dev TOTP for "${key}". Sign in once to generate a code.`);
process.exit(2);