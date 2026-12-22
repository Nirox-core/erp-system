import "server-only";

import { createHash, randomBytes } from "node:crypto";

import {
  maskSecret,
  marketplaceWebhookContext,
  notificationChannelContext,
  openCredentials,
  pushSubscriptionContext,
  sealCredentials,
} from "@/lib/crypto/aead";
import { getCredentialKeyRing } from "@/lib/marketplace/credentials";

/**
 * Phase 7 secrets at rest: AES-256-GCM with the Phase 4 key ring (CREDENTIALS_ENCRYPTION_KEY).
 * Every blob is bound by its AAD to tenant + row (+ channel/provider or owner), so a ciphertext
 * copied to another row, tenant or user fails to open. Plain values never reach logs or audit rows.
 */
type ChannelTarget = { tenantId: string; configId: string; channel: string; provider: string };

export function sealChannelSecrets(target: ChannelTarget, secrets: Readonly<Record<string, string>>) {
  const { blob, keyVersion } = sealCredentials(
    secrets,
    getCredentialKeyRing(),
    notificationChannelContext(target.tenantId, target.configId, target.channel, target.provider)
  );
  const preview: Record<string, string> = {};
  for (const [key, value] of Object.entries(secrets)) preview[key] = maskSecret(value);
  return { ciphertext: blob, keyVersion, preview };
}

export function openChannelSecrets(target: ChannelTarget, sealed: { ciphertext: Buffer; keyVersion: number }): Record<string, string> {
  return openCredentials(
    sealed.ciphertext,
    sealed.keyVersion,
    getCredentialKeyRing(),
    notificationChannelContext(target.tenantId, target.configId, target.channel, target.provider)
  );
}

export type PushSubscriptionSecret = { endpoint: string; p256dh: string; auth: string };

export function pushEndpointHash(endpoint: string): string {
  return createHash("sha256").update(endpoint, "utf8").digest("hex");
}

export function sealPushSubscription(target: { tenantId: string; subscriptionId: string; userId: string }, sub: PushSubscriptionSecret) {
  const { blob, keyVersion } = sealCredentials(
    { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
    getCredentialKeyRing(),
    pushSubscriptionContext(target.tenantId, target.subscriptionId, target.userId)
  );
  return { ciphertext: blob, keyVersion };
}

export function openPushSubscription(
  target: { tenantId: string; subscriptionId: string; userId: string },
  sealed: { ciphertext: Buffer; keyVersion: number }
): PushSubscriptionSecret {
  const v = openCredentials(sealed.ciphertext, sealed.keyVersion, getCredentialKeyRing(),
    pushSubscriptionContext(target.tenantId, target.subscriptionId, target.userId));
  return { endpoint: v.endpoint ?? "", p256dh: v.p256dh ?? "", auth: v.auth ?? "" };
}

/** New inbound webhook secret (256 random bits). The plain value is shown to the admin once. */
export function createMarketplaceWebhookSecret(tenantId: string, connectionId: string, channel: string) {
  const plain = `mkwh_${randomBytes(32).toString("base64url")}`;
  const { blob, keyVersion } = sealCredentials({ secret: plain }, getCredentialKeyRing(),
    marketplaceWebhookContext(tenantId, connectionId, channel));
  return { plain, ciphertext: blob, keyVersion };
}

/** A secret the merchant pasted (e.g. the Shopify admin webhook key). Never returned again. */
export function sealMarketplaceWebhookSecret(tenantId: string, connectionId: string, channel: string, plain: string) {
  const { blob, keyVersion } = sealCredentials({ secret: plain }, getCredentialKeyRing(),
    marketplaceWebhookContext(tenantId, connectionId, channel));
  return { ciphertext: blob, keyVersion };
}

export function openMarketplaceWebhookSecret(
  target: { tenantId: string; connectionId: string; channel: string },
  sealed: { ciphertext: Buffer; keyVersion: number }
): string {
  return openCredentials(sealed.ciphertext, sealed.keyVersion, getCredentialKeyRing(),
    marketplaceWebhookContext(target.tenantId, target.connectionId, target.channel)).secret ?? "";
}

/** Deployment switch. Anything but the exact string "true" keeps live notification channels closed. */
export function isLiveNotificationsEnabled(): boolean {
  return process.env.NOTIFICATIONS_LIVE_ENABLED === "true";
}
