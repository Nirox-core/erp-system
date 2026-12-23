import "server-only";

import { CredentialCryptoError, parseKeyRing } from "@/lib/crypto/aead";

import { impersonationKeys } from "./impersonation-token";

export const IMPERSONATION_COOKIE = "oms_support_session";
export const IMPERSONATION_TTL_MINUTES = 30;

/** Outlives the 30-minute session on purpose: an expired session must be seen as ended, not as "none". */
export const impersonationCookieOptions = {
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge: 60 * 60 * 12,
};

/** Signing keys, or null when no encryption key is configured (impersonation is then unavailable). */
export function loadImpersonationKeys(): Buffer[] | null {
  try {
    return impersonationKeys(
      parseKeyRing({
        key: process.env.CREDENTIALS_ENCRYPTION_KEY,
        version: process.env.CREDENTIALS_ENCRYPTION_KEY_VERSION,
        previous: process.env.CREDENTIALS_ENCRYPTION_PREVIOUS_KEYS,
      })
    );
  } catch (err) {
    if (!(err instanceof CredentialCryptoError)) throw err;
    console.error(`[impersonation] signing key unavailable: ${err.code}`);
    return null;
  }
}
