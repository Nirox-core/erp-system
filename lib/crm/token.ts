/**
 * Public quote link secrets. 256 random bits; only the SHA-256 hash is ever stored or sent to the
 * database. The plain value exists in the link returned once by the send action and in the buyer's URL.
 */
import { createHash, randomBytes } from "node:crypto";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function generateQuoteToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashQuoteToken(token) };
}

export function hashQuoteToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Cheap shape check so malformed URLs never reach the database. */
export function isQuoteLinkShape(slug: string, token: string): boolean {
  return SLUG.test(slug) && TOKEN.test(token);
}

export function quoteLinkPath(slug: string, token: string): string {
  return `/quote/${slug}/${token}`;
}
