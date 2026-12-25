#!/usr/bin/env node
/** LOCAL ONLY. Prints the current two-step code of a dev user (default: admin). Usage: npm run dev:code */
import { DEV_USERS, devTotpSecret } from "./dev-users.mjs";
import { assertLoopback, localStatus } from "./local-stack.mjs";
import { totp } from "./totp.mjs";

const key = process.argv[2] ?? "admin";
const user = DEV_USERS.find((u) => u.key === key && u.totp);
if (!user) {
  console.error(`No dev authenticator for "${key}".`);
  process.exit(2);
}
const status = localStatus();
assertLoopback("API_URL", status.API_URL);
console.log(`${user.email}: ${totp(devTotpSecret(status, key))} (valid for ${30 - (Math.floor(Date.now() / 1000) % 30)} s)`);
