import "server-only";

import { CONNECTORS } from "@/adapters/marketplace/registry";
import type { ConnectorId } from "@/adapters/marketplace/types";
import {
  channelCredentialContext,
  CredentialCryptoError,
  maskSecret,
  openCredentials,
  parseKeyRing,
  sealCredentials,
  type KeyRing,
} from "@/lib/crypto/aead";

/**
 * Server-only credential sealing. The key ring comes from CREDENTIALS_ENCRYPTION_KEY
 * (+ _VERSION / _PREVIOUS_KEYS) and is never sent to the client or logged. Missing or malformed
 * keys fail closed: live connections cannot be created, rotated, or used without them.
 */
let ring: KeyRing | null = null;

export class CredentialKeyUnavailableError extends Error {
  constructor() {
    super("Credential encryption key is not configured");
    this.name = "CredentialKeyUnavailableError";
  }
}

export function getCredentialKeyRing(): KeyRing {
  if (ring) return ring;
  try {
    ring = parseKeyRing({
      key: process.env.CREDENTIALS_ENCRYPTION_KEY,
      version: process.env.CREDENTIALS_ENCRYPTION_KEY_VERSION,
      previous: process.env.CREDENTIALS_ENCRYPTION_PREVIOUS_KEYS,
    });
    return ring;
  } catch (err) {
    if (err instanceof CredentialCryptoError) {
      console.error(`[credentials] key ring unavailable: ${err.code}`);
      throw new CredentialKeyUnavailableError();
    }
    throw err;
  }
}

export type SealedCredentials = {
  /** Hex of the sealed blob, written with decode(.., 'hex'). */
  ciphertextHex: string;
  keyVersion: number;
  /** Masked secrets for display; non-secret account fields are stored in external_account_ref. */
  preview: Record<string, string>;
  accountRef: string | null;
};

export function sealConnectionCredentials(input: {
  tenantId: string;
  connectionId: string;
  channel: string;
  connectorId: ConnectorId;
  values: Readonly<Record<string, string>>;
}): SealedCredentials {
  const def = CONNECTORS[input.connectorId];
  const { blob, keyVersion } = sealCredentials(
    input.values,
    getCredentialKeyRing(),
    channelCredentialContext(input.tenantId, input.connectionId, input.channel)
  );
  const preview: Record<string, string> = {};
  for (const field of def.credentialFields) {
    const value = input.values[field.key];
    if (field.secret && typeof value === "string") preview[field.key] = maskSecret(value);
  }
  const accountRef = def.accountRefField ? input.values[def.accountRefField] ?? null : null;
  return { ciphertextHex: blob.toString("hex"), keyVersion, preview, accountRef };
}

export function openConnectionCredentials(input: {
  tenantId: string;
  connectionId: string;
  channel: string;
  ciphertext: Buffer;
  keyVersion: number;
}): Record<string, string> {
  return openCredentials(
    input.ciphertext,
    input.keyVersion,
    getCredentialKeyRing(),
    channelCredentialContext(input.tenantId, input.connectionId, input.channel)
  );
}
