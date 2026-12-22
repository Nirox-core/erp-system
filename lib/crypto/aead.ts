/**
 * AES-256-GCM sealing for third-party credentials (pure; key material is passed in).
 *
 * Blob layout (stored in channel_connections.credentials_ciphertext):
 *   [0]      format version (1)
 *   [1..2]   key version, uint16 big-endian (also stored in credentials_key_version)
 *   [3..14]  96-bit random IV
 *   [15..30] 128-bit GCM auth tag
 *   [31..]   ciphertext of the JSON credential map
 * Additional authenticated data = header bytes + caller context (tenant, connection, channel),
 * so a blob copied onto another row, tenant, or channel fails to decrypt.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const FORMAT_V1 = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 3;
const KEY_BYTES = 32;

export type CredentialCryptoErrorCode = "key_missing" | "key_invalid" | "unknown_key_version" | "decrypt_failed" | "payload_invalid";

export class CredentialCryptoError extends Error {
  readonly code: CredentialCryptoErrorCode;
  constructor(code: CredentialCryptoErrorCode) {
    // Messages never include key material or plaintext.
    super(`Credential encryption error: ${code}`);
    this.name = "CredentialCryptoError";
    this.code = code;
  }
}

export type KeyRing = {
  current: { version: number; key: Buffer };
  previous: ReadonlyMap<number, Buffer>;
};

function decodeKey(raw: string): Buffer {
  const value = raw.trim();
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== KEY_BYTES) throw new CredentialCryptoError("key_invalid");
  return key;
}

function parseVersion(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d{1,5}$/.test(raw.trim())) throw new CredentialCryptoError("key_invalid");
  const version = Number(raw.trim());
  if (version < 1 || version > 32767) throw new CredentialCryptoError("key_invalid");
  return version;
}

/**
 * key: base64 or hex, 32 bytes. version: 1-32767 (default 1).
 * previous: "2:<base64>,1:<base64>" for decrypting rows sealed before a rotation.
 */
export function parseKeyRing(env: { key?: string; version?: string; previous?: string }): KeyRing {
  if (!env.key || env.key.trim() === "") throw new CredentialCryptoError("key_missing");
  const current = { version: parseVersion(env.version, 1), key: decodeKey(env.key) };
  const previous = new Map<number, Buffer>();
  for (const entry of (env.previous ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const idx = entry.indexOf(":");
    if (idx <= 0) throw new CredentialCryptoError("key_invalid");
    const version = parseVersion(entry.slice(0, idx), 0);
    if (version === current.version) throw new CredentialCryptoError("key_invalid");
    previous.set(version, decodeKey(entry.slice(idx + 1)));
  }
  return { current, previous };
}

function header(keyVersion: number): Buffer {
  const h = Buffer.alloc(HEADER_BYTES);
  h.writeUInt8(FORMAT_V1, 0);
  h.writeUInt16BE(keyVersion, 1);
  return h;
}

export function sealCredentials(values: Readonly<Record<string, string>>, ring: KeyRing, context: string): { blob: Buffer; keyVersion: number } {
  const plaintext = Buffer.from(JSON.stringify(values), "utf8");
  const head = header(ring.current.version);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", ring.current.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.concat([head, Buffer.from(context, "utf8")]));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  plaintext.fill(0);
  return { blob: Buffer.concat([head, iv, tag, ciphertext]), keyVersion: ring.current.version };
}

export function openCredentials(blob: Buffer, storedKeyVersion: number, ring: KeyRing, context: string): Record<string, string> {
  if (blob.length < HEADER_BYTES + IV_BYTES + TAG_BYTES + 1 || blob.readUInt8(0) !== FORMAT_V1) {
    throw new CredentialCryptoError("payload_invalid");
  }
  const keyVersion = blob.readUInt16BE(1);
  if (keyVersion !== storedKeyVersion) throw new CredentialCryptoError("payload_invalid");
  const key = keyVersion === ring.current.version ? ring.current.key : ring.previous.get(keyVersion);
  if (!key) throw new CredentialCryptoError("unknown_key_version");

  const head = blob.subarray(0, HEADER_BYTES);
  const iv = blob.subarray(HEADER_BYTES, HEADER_BYTES + IV_BYTES);
  const tag = blob.subarray(HEADER_BYTES + IV_BYTES, HEADER_BYTES + IV_BYTES + TAG_BYTES);
  const ciphertext = blob.subarray(HEADER_BYTES + IV_BYTES + TAG_BYTES);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.concat([head, Buffer.from(context, "utf8")]));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new CredentialCryptoError("decrypt_failed");
  }
  try {
    const parsed: unknown = JSON.parse(plaintext.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new CredentialCryptoError("payload_invalid");
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== "string") throw new CredentialCryptoError("payload_invalid");
      out[k] = v;
    }
    return out;
  } finally {
    plaintext.fill(0);
  }
}

/** "••••wxyz" for secrets of 16+ chars, "••••" otherwise (never reveals short secrets). */
export function maskSecret(value: string): string {
  return value.length >= 16 ? `••••${value.slice(-4)}` : "••••";
}

/** AAD context for a courier connection's API keys. Profile included: express keys never open as surface keys. */
export function courierCredentialContext(tenantId: string, connectionId: string, provider: string, profile: string): string {
  return `omschannel:courier_credentials:v1:${tenantId}:${connectionId}:${provider}:${profile}`;
}

/** AAD context for a courier connection's webhook secret (a different purpose, so a different context). */
export function courierWebhookContext(tenantId: string, connectionId: string): string {
  return `omschannel:courier_webhook:v1:${tenantId}:${connectionId}`;
}

/** AAD context for a notification channel config (Slack webhook URL, bot tokens, SMTP / SMS / WhatsApp keys). */
export function notificationChannelContext(tenantId: string, configId: string, channel: string, provider: string): string {
  return `omschannel:notification_channel:v1:${tenantId}:${configId}:${channel}:${provider}`;
}

/** AAD context for a Web Push subscription (endpoint + p256dh/auth keys), bound to its owner. */
export function pushSubscriptionContext(tenantId: string, subscriptionId: string, userId: string): string {
  return `omschannel:push_subscription:v1:${tenantId}:${subscriptionId}:${userId}`;
}

/** AAD context for a marketplace connection's inbound webhook secret. */
export function marketplaceWebhookContext(tenantId: string, connectionId: string, channel: string): string {
  return `omschannel:marketplace_webhook:v1:${tenantId}:${connectionId}:${channel}`;
}

/** AAD context for a channel connection row. */
export function channelCredentialContext(tenantId: string, connectionId: string, channel: string): string {
  return `omschannel:channel_credentials:v1:${tenantId}:${connectionId}:${channel}`;
}
