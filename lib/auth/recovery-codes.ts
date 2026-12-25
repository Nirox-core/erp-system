/** Single-use codes for a lost phone. Pure, node-testable. Postgres stores only the hashes. */
import { createHash, randomBytes } from "node:crypto";

export const RECOVERY_CODE_COUNT = 10;
/** Crockford base32: no I, L, O or U, so a code read from paper cannot be mistaken. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const LENGTH = 16;

/** 80 random bits as XXXX-XXXX-XXXX-XXXX. Too many to guess, so a fast hash is enough. */
export function generateRecoveryCode(): string {
  // 256 is a multiple of 32: every character is equally likely.
  const chars = Array.from(randomBytes(LENGTH), (b) => ALPHABET[b % 32]).join("");
  return chars.match(/.{4}/g)!.join("-");
}

export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) codes.add(generateRecoveryCode());
  return [...codes];
}

/** What people type: any case, spaces or dashes, and the look-alike letters. Null when it cannot be a code. */
export function normalizeRecoveryCode(input: string): string | null {
  if (input.length > 64) return null;
  const code = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return new RegExp(`^[${ALPHABET}]{${LENGTH}}$`).test(code) ? code : null;
}

/** Bound to the user, so equal codes of two people never have equal hashes. */
export function hashRecoveryCode(userId: string, code: string): string {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) throw new Error("Not a recovery code");
  return createHash("sha256").update(`oms:mfa-recovery:v1:${userId}:${normalized}`).digest("hex");
}
