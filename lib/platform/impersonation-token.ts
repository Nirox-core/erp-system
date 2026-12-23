/**
 * Impersonation cookie (pure; keys are passed in).
 *
 *   v1.<256-bit random token>.<HMAC-SHA256(key, "v1|" + userId + "|" + token)>
 *
 * The database stores only sha256(token), so a leaked impersonation_sessions row cannot be turned
 * into a cookie. The HMAC binds the cookie to the signed-in user and rejects tampering before any
 * lookup; it grants nothing by itself. Expiry, revocation, target and platform-admin status are
 * re-checked in Postgres on every request.
 */
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

import type { KeyRing } from "../crypto/aead.ts";

const VERSION = "v1";
const SHAPE = /^v1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;

/** Purpose-bound signing keys derived from the credential key ring, current first. */
export function impersonationKeys(ring: KeyRing): Buffer[] {
  return [ring.current.key, ...ring.previous.values()].map((key) =>
    Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "omschannel:impersonation_cookie:v1", 32))
  );
}

export function hashImpersonationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sign(token: string, userId: string, key: Buffer): Buffer {
  return createHmac("sha256", key).update(`${VERSION}|${userId}|${token}`).digest();
}

export function mintImpersonationCookie(userId: string, keys: readonly Buffer[]): { cookie: string; sessionHash: string } {
  const key = keys[0];
  if (!key) throw new Error("No impersonation signing key");
  const token = randomBytes(32).toString("base64url");
  return {
    cookie: `${VERSION}.${token}.${sign(token, userId, key).toString("base64url")}`,
    sessionHash: hashImpersonationToken(token),
  };
}

/** The session hash to look up, or null for a malformed, tampered or foreign cookie. */
export function readImpersonationCookie(value: string, userId: string, keys: readonly Buffer[]): string | null {
  const match = SHAPE.exec(value);
  if (!match) return null;
  const [, token, mac] = match;
  const given = Buffer.from(mac, "base64url");
  const valid = keys.some((key) => {
    const expected = sign(token, userId, key);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  return valid ? hashImpersonationToken(token) : null;
}
