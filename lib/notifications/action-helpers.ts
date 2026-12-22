import "server-only";

import { sql } from "drizzle-orm";

import { toActionFailure } from "@/lib/auth/guards";
import { StaleRecordError } from "@/lib/catalog/action-helpers";
import { CredentialCryptoError } from "@/lib/crypto/aead";
import type { DbTx } from "@/lib/db";
import type { ActionFailure } from "@/lib/db/errors";
import { SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { CredentialKeyUnavailableError } from "@/lib/marketplace/credentials";

/** Codes whose DETAIL is always set by our own RAISE (a field / state name, never row data). */
const OUR_DETAIL_CODES = new Set<ActionFailure["error"]>(["notification_channel_inactive", "notification_config"]);

const CONSTRAINT_FIELD: Record<string, string> = {
  notification_channel_configs_channel_key: "channel",
  notification_channel_configs_provider_check: "provider",
  notification_channel_configs_shape: "target",
  notification_rules_event_key: "eventType",
  notification_rules_channels_check: "channels",
  notification_settings_quiet_check: "quietStart",
  notification_settings_surge_check: "surgeThreshold",
  user_notification_preferences_phone_format: "phoneE164",
  user_notification_preferences_muted_shape: "mutedChannels",
  push_subscriptions_endpoint_key: "endpoint",
  push_subscriptions_shape: "endpoint",
};

function constraintName(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth += 1) {
    const { constraint_name: name, cause } = current as { constraint_name?: unknown; cause?: unknown };
    if (typeof name === "string") return name;
    current = cause;
  }
  return null;
}

/**
 * Expected failures -> typed ActionFailure (translated by `errors.<code>`). Anything unexpected is
 * logged with context and rethrown to the error boundary. Postgres DETAIL is never forwarded,
 * except for our own field-name details.
 */
export function alertsFailure(err: unknown, context: string): ActionFailure {
  if (err instanceof StaleRecordError) return { ok: false, error: "stale" };
  if (err instanceof CredentialKeyUnavailableError) return { ok: false, error: "encryption_unavailable" };
  if (err instanceof CredentialCryptoError) {
    console.error(`[action:${context}] credential sealing failed: ${err.code}`);
    return { ok: false, error: "encryption_unavailable" };
  }
  if (err instanceof SyncWorkerNotConfiguredError) {
    console.error(`[action:${context}] sync worker database role not configured`);
    return { ok: false, error: "worker_unavailable" };
  }
  const failure = toActionFailure(err, context);
  const constraint = constraintName(err);
  const field = CONSTRAINT_FIELD[constraint ?? ""];
  if (failure.error === "duplicate" || failure.error === "invalid_input") {
    const detailField = !constraint && /^[a-z_]{1,40}$/.test(failure.detail ?? "") ? failure.detail : null;
    const key = field ?? detailField;
    return { ok: false, error: failure.error, fieldErrors: key ? { [key]: [failure.error === "duplicate" ? "duplicate" : "invalid"] } : undefined };
  }
  return OUR_DETAIL_CODES.has(failure.error) ? failure : { ok: false, error: failure.error };
}

export async function currentTenantId(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ id: string | null }>(sql`select app.current_tenant_id()::text as id`);
  const id = rows[0]?.id;
  if (!id) throw Object.assign(new Error("No tenant context"), { code: "42501" });
  return id;
}

export async function currentUserId(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ id: string | null }>(sql`select app.current_app_user_id()::text as id`);
  const id = rows[0]?.id;
  if (!id) throw Object.assign(new Error("No user context"), { code: "42501" });
  return id;
}

export const notificationConfigError = (detail: string) =>
  Object.assign(new Error("invalid notification config"), { code: "OM073", detail });
