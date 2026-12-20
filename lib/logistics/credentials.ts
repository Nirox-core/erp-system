import "server-only";

import { randomBytes } from "node:crypto";

import { COURIERS } from "@/adapters/courier/registry";
import type { CourierProfile, CourierProviderId } from "@/adapters/courier/types";
import { courierCredentialContext, courierWebhookContext, maskSecret, openCredentials, sealCredentials } from "@/lib/crypto/aead";
import { getCredentialKeyRing } from "@/lib/marketplace/credentials";

/**
 * Courier secrets at rest: AES-256-GCM with the Phase 4 key ring. The additional authenticated data
 * binds a blob to tenant + connection + carrier + profile, so it cannot be moved to another row.
 */
type Target = { tenantId: string; connectionId: string; provider: CourierProviderId; profile: CourierProfile };

export function sealCourierCredentials(target: Target, values: Readonly<Record<string, string>>) {
  const def = COURIERS[target.provider];
  const { blob, keyVersion } = sealCredentials(
    values,
    getCredentialKeyRing(),
    courierCredentialContext(target.tenantId, target.connectionId, target.provider, target.profile)
  );
  const preview: Record<string, string> = {};
  for (const field of def.credentialFields) {
    const value = values[field.key];
    if (field.secret && value) preview[field.key] = maskSecret(value);
  }
  return {
    ciphertextHex: blob.toString("hex"),
    keyVersion,
    preview,
    accountRef: def.accountRefField ? values[def.accountRefField] ?? null : null,
  };
}

export function openCourierCredentials(target: Target, sealed: { ciphertext: Buffer; keyVersion: number }): Record<string, string> {
  return openCredentials(
    sealed.ciphertext,
    sealed.keyVersion,
    getCredentialKeyRing(),
    courierCredentialContext(target.tenantId, target.connectionId, target.provider, target.profile)
  );
}

/** New webhook secret (256 random bits). The plain value is returned to the admin once, never stored. */
export function createWebhookSecret(tenantId: string, connectionId: string) {
  const plain = `whsec_${randomBytes(32).toString("base64url")}`;
  const { blob, keyVersion } = sealCredentials({ secret: plain }, getCredentialKeyRing(), courierWebhookContext(tenantId, connectionId));
  return { plain, ciphertextHex: blob.toString("hex"), keyVersion };
}

export function openWebhookSecret(tenantId: string, connectionId: string, sealed: { ciphertext: Buffer; keyVersion: number }): string {
  return openCredentials(sealed.ciphertext, sealed.keyVersion, getCredentialKeyRing(), courierWebhookContext(tenantId, connectionId)).secret ?? "";
}

/** Deployment switch. Anything but the exact string "true" keeps live carriers closed. */
export function isLiveCourierEnabled(): boolean {
  return process.env.COURIER_LIVE_ENABLED === "true";
}
