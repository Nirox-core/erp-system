"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { assertFresh, invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { alertsFailure, currentTenantId, currentUserId, notificationConfigError } from "@/lib/notifications/action-helpers";
import {
  createMarketplaceWebhookSecret,
  pushEndpointHash,
  sealChannelSecrets,
  sealMarketplaceWebhookSecret,
  sealPushSubscription,
} from "@/lib/notifications/credentials";
import { isProviderFor, parseProviderSettings, parseProviderTarget, type NotificationProvider } from "@/lib/notifications/providers";
import {
  channelRefSchema,
  channelSaveSchema,
  channelStatusSchema,
  paymentReminderSettingsSchema,
  preferencesSchema,
  pushSubscribeSchema,
  pushUnsubscribeSchema,
  ruleSaveSchema,
  settingsSchema,
  simulateSchema,
  webhookSecretSchema,
} from "@/lib/notifications/schemas";
import { checkPushEndpoint } from "@/lib/notifications/ssrf";
import { runNotificationWorker, type NotificationRunSummary } from "@/lib/notifications/worker";
import type { MembershipRole } from "@/types";

/**
 * Phase 7 alert settings actions. Every action: verified session + RBAC (guardTenantAction), Zod,
 * tenant transaction (withTenant), role re-read under lock for manager writes (requireRoleLocked;
 * the DB guards repeat it), optimistic concurrency (expectedUpdatedAt) and one redacted action-log
 * row in the same transaction. Secrets are sealed in Node (AES-256-GCM, AAD-bound) before the
 * INSERT/UPDATE; app_runtime can write but never SELECT the ciphertext, and audit rows carry
 * masked previews / field names only.
 */
const MANAGERS = ["tenant_admin", "operations_manager"] as const satisfies readonly MembershipRole[];

function refresh(): void {
  revalidatePath("/settings/notifications");
  revalidatePath("/", "layout");
}

const notFound = () => Object.assign(new Error("not found"), { code: "OM002" });
const providerErrors = (fieldErrors: Record<string, string>) => ({
  ok: false as const,
  error: "invalid_input" as const,
  fieldErrors: Object.fromEntries(Object.entries(fieldErrors).map(([k, v]) => [k, [v]])),
});

// ---------------------------------------------------------------------------
// Own preferences (any member)
// ---------------------------------------------------------------------------
export async function updateMyNotificationPreferencesAction(input: z.input<typeof preferencesSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("alerts.view", "alerts.preferences.update");
  if (!guard.ok) return guard.failure;
  const parsed = preferencesSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      // RLS + the guard trigger restrict this to the caller's own row.
      const existing = await tx.execute<{ muted_channels: unknown; chime_enabled: boolean; toast_enabled: boolean; phone_e164: string | null; updated_at: string }>(sql`
        select muted_channels, chime_enabled, toast_enabled, phone_e164, updated_at
        from public.user_notification_preferences for update`);
      const before = existing[0];
      if (before) assertFresh(before.updated_at, v.expectedUpdatedAt ?? undefined);
      await tx.execute(sql`
        insert into public.user_notification_preferences (tenant_id, muted_channels, chime_enabled, toast_enabled, phone_e164)
        values (app.current_tenant_id(), ${JSON.stringify(v.mutedChannels)}::jsonb, ${v.chimeEnabled}, ${v.toastEnabled}, ${v.phoneE164})
        on conflict (tenant_id, user_id) do update set muted_channels = excluded.muted_channels, chime_enabled = excluded.chime_enabled,
          toast_enabled = excluded.toast_enabled, phone_e164 = excluded.phone_e164`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertPreferencesUpdated,
        entityType: "notification_preferences",
        entityId: await currentUserId(tx),
        // The phone number is personal data: only whether one is set is recorded.
        before: before ? { muted_channels: before.muted_channels, chime_enabled: before.chime_enabled, toast_enabled: before.toast_enabled, phone_set: before.phone_e164 !== null } : null,
        after: { muted_channels: v.mutedChannels, chime_enabled: v.chimeEnabled, toast_enabled: v.toastEnabled, phone_set: v.phoneE164 !== null },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return alertsFailure(err, "alerts-preferences");
  }
}

// ---------------------------------------------------------------------------
// Rules + quiet hours / surge (managers)
// ---------------------------------------------------------------------------
export async function saveAlertRuleAction(input: z.input<typeof ruleSaveSchema>): Promise<ActionResultWith<{ ruleId: string }>> {
  const guard = await guardTenantAction("alerts.manage", "alerts.rule.save");
  if (!guard.ok) return guard.failure;
  const parsed = ruleSaveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const channels = `{${v.channels.join(",")}}`;
  const roles = `{${v.audienceRoles.join(",")}}`;
  try {
    const ruleId = await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const rows = await tx.execute<{ id: string; enabled: boolean; in_app: boolean; channels: string[]; audience_roles: string[]; bypass_quiet_hours: boolean; updated_at: string }>(sql`
        select id, enabled, in_app, channels, audience_roles, bypass_quiet_hours, updated_at
        from public.notification_rules where event_type = ${v.eventType} for update`);
      const before = rows[0];
      let id: string;
      if (before) {
        // An existing rule may only be changed from a form that loaded it.
        if (!v.expectedUpdatedAt) throw Object.assign(new Error("stale"), { code: "OM041" });
        assertFresh(before.updated_at, v.expectedUpdatedAt);
        await tx.execute(sql`
          update public.notification_rules set enabled = ${v.enabled}, in_app = ${v.inApp}, channels = ${channels}::text[],
            audience_roles = ${roles}::text[], bypass_quiet_hours = ${v.bypassQuietHours}
          where id = ${before.id}::uuid`);
        id = before.id;
      } else {
        const ins = await tx.execute<{ id: string }>(sql`
          insert into public.notification_rules (tenant_id, event_type, enabled, in_app, channels, audience_roles, bypass_quiet_hours)
          values (app.current_tenant_id(), ${v.eventType}, ${v.enabled}, ${v.inApp}, ${channels}::text[], ${roles}::text[], ${v.bypassQuietHours})
          returning id`);
        id = ins[0].id;
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertRuleUpdated,
        entityType: "notification_rule",
        entityId: id,
        summary: `Alert rule for ${v.eventType}`,
        before: before ? { enabled: before.enabled, in_app: before.in_app, channels: before.channels, audience_roles: before.audience_roles, bypass_quiet_hours: before.bypass_quiet_hours } : null,
        after: { enabled: v.enabled, in_app: v.inApp, channels: v.channels, audience_roles: v.audienceRoles, bypass_quiet_hours: v.bypassQuietHours },
      });
      return id;
    });
    refresh();
    return { ok: true, data: { ruleId } };
  } catch (err) {
    return alertsFailure(err, "alerts-rule");
  }
}

export async function updateAlertSettingsAction(input: z.input<typeof settingsSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("alerts.manage", "alerts.settings.update");
  if (!guard.ok) return guard.failure;
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const rows = await tx.execute<Record<string, unknown> & { updated_at: string }>(sql`
        select quiet_hours_enabled, to_char(quiet_start, 'HH24:MI') as quiet_start, to_char(quiet_end, 'HH24:MI') as quiet_end,
          quiet_allow_critical, surge_enabled, surge_threshold, surge_window_seconds, updated_at
        from public.notification_settings for update`);
      const before = rows[0];
      if (before) {
        if (!v.expectedUpdatedAt) throw Object.assign(new Error("stale"), { code: "OM041" });
        assertFresh(before.updated_at, v.expectedUpdatedAt);
      }
      await tx.execute(sql`
        insert into public.notification_settings (tenant_id, quiet_hours_enabled, quiet_start, quiet_end, quiet_allow_critical,
          surge_enabled, surge_threshold, surge_window_seconds)
        values (app.current_tenant_id(), ${v.quietHoursEnabled}, ${v.quietStart}::time, ${v.quietEnd}::time, ${v.quietAllowCritical},
          ${v.surgeEnabled}, ${v.surgeThreshold}, ${v.surgeWindowSeconds})
        on conflict (tenant_id) do update set quiet_hours_enabled = excluded.quiet_hours_enabled, quiet_start = excluded.quiet_start,
          quiet_end = excluded.quiet_end, quiet_allow_critical = excluded.quiet_allow_critical, surge_enabled = excluded.surge_enabled,
          surge_threshold = excluded.surge_threshold, surge_window_seconds = excluded.surge_window_seconds`);
      const beforeValues = before
        ? Object.fromEntries(Object.entries(before).filter(([k]) => k !== "updated_at"))
        : null;
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertSettingsUpdated,
        entityType: "notification_settings",
        entityId: await currentTenantId(tx),
        before: beforeValues,
        after: {
          quiet_hours_enabled: v.quietHoursEnabled, quiet_start: v.quietStart, quiet_end: v.quietEnd, quiet_allow_critical: v.quietAllowCritical,
          surge_enabled: v.surgeEnabled, surge_threshold: v.surgeThreshold, surge_window_seconds: v.surgeWindowSeconds,
        },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return alertsFailure(err, "alerts-settings");
  }
}

/** Turns the scheduled overdue-payment e-mails on or off. Separate from the alert form: these go to customers, not to members. */
export async function updatePaymentReminderSettingsAction(input: z.input<typeof paymentReminderSettingsSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("alerts.manage", "alerts.payment_reminders.update");
  if (!guard.ok) return guard.failure;
  const parsed = paymentReminderSettingsSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const rows = await tx.execute<{ payment_reminders_enabled: boolean; updated_at: string }>(
        sql`select payment_reminders_enabled, updated_at from public.notification_settings for update`
      );
      const before = rows[0];
      if (before) {
        if (!v.expectedUpdatedAt) throw Object.assign(new Error("stale"), { code: "OM041" });
        assertFresh(before.updated_at, v.expectedUpdatedAt);
      }
      await tx.execute(sql`
        insert into public.notification_settings (tenant_id, payment_reminders_enabled) values (app.current_tenant_id(), ${v.enabled})
        on conflict (tenant_id) do update set payment_reminders_enabled = excluded.payment_reminders_enabled`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertSettingsUpdated,
        entityType: "notification_settings",
        entityId: await currentTenantId(tx),
        summary: `Scheduled payment reminders turned ${v.enabled ? "on" : "off"}`,
        before: { payment_reminders_enabled: before?.payment_reminders_enabled ?? false },
        after: { payment_reminders_enabled: v.enabled },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return alertsFailure(err, "alerts-payment-reminders");
  }
}

// ---------------------------------------------------------------------------
// Channel configs (managers; secrets sealed, never returned)
// ---------------------------------------------------------------------------
type ConfigLock = { channel: string; provider: string; sandbox: boolean; status: string; display_name: string | null; target: unknown; has_secret: boolean; updated_at: string };

async function lockConfig(tx: DbTx, configId: string, expectedUpdatedAt: string): Promise<ConfigLock> {
  await requireRoleLocked(tx, MANAGERS);
  const rows = await tx.execute<ConfigLock>(sql`
    select channel, provider, sandbox, status, display_name, target, credentials_updated_at is not null as has_secret, updated_at
    from public.notification_channel_configs where id = ${configId}::uuid for update`);
  const row = rows[0];
  if (!row) throw notFound();
  assertFresh(row.updated_at, expectedUpdatedAt);
  return row;
}

export async function saveNotificationChannelAction(
  input: z.input<typeof channelSaveSchema>
): Promise<ActionResultWith<{ configId: string; credentialsPreview: Record<string, string> }>> {
  const guard = await guardTenantAction("alerts.manage", "alerts.channel.save");
  if (!guard.ok) return guard.failure;
  const parsed = channelSaveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  if (!isProviderFor(v.channel, v.provider)) return { ok: false, error: "invalid_input", fieldErrors: { provider: ["invalid"] } };
  const provider: NotificationProvider = v.provider;
  const sandbox = v.mode === "sandbox";

  // Target is always validated; secrets only when supplied (live). Slack URLs are SSRF-checked here
  // and again at dispatch.
  let target: Record<string, string | number>;
  let secrets: Record<string, string> | null = null;
  if (!sandbox && v.secrets) {
    const settings = parseProviderSettings(provider, { target: v.target, secrets: v.secrets });
    if (!settings.ok) return providerErrors(settings.fieldErrors);
    target = settings.value.target;
    secrets = settings.value.secrets;
  } else {
    const t = parseProviderTarget(provider, v.target);
    if (!t.ok) return providerErrors(t.fieldErrors);
    target = t.value;
  }

  try {
    const data = await withTenant(async (tx) => {
      const tenantId = await currentTenantId(tx);
      if (!v.configId) {
        await requireRoleLocked(tx, MANAGERS);
        const configId = randomUUID();
        const sealed = secrets ? sealChannelSecrets({ tenantId, configId, channel: v.channel, provider }, secrets) : null;
        if (!sandbox && !sealed) throw notificationConfigError("secrets");
        await tx.execute(sql`
          insert into public.notification_channel_configs (id, tenant_id, channel, provider, sandbox, status, display_name, target,
            credentials_ciphertext, credentials_key_version, credentials_preview, credentials_updated_at)
          values (${configId}::uuid, ${tenantId}::uuid, ${v.channel}, ${provider}, ${sandbox}, 'active', ${v.displayName},
            ${JSON.stringify(target)}::jsonb, decode(${sealed ? sealed.ciphertext.toString("hex") : null}::text, 'hex'), ${sealed?.keyVersion ?? null}::smallint,
            ${JSON.stringify(sealed?.preview ?? {})}::jsonb, ${sealed ? new Date().toISOString() : null}::timestamptz)`);
        await logAction(tx, {
          action: AUDIT_ACTIONS.alertChannelSaved,
          entityType: "notification_channel",
          entityId: configId,
          summary: `Added ${v.channel} alerts (${provider}, ${v.mode})`,
          after: { channel: v.channel, provider, mode: v.mode, display_name: v.displayName, target },
        });
        if (sealed) {
          await logAction(tx, {
            action: AUDIT_ACTIONS.alertChannelCredentialUpdated,
            entityType: "notification_channel",
            entityId: configId,
            summary: `Stored ${v.channel} credentials`,
            metadata: { fields: Object.keys(secrets ?? {}), preview: sealed.preview, key_version: sealed.keyVersion },
          });
        }
        return { configId, credentialsPreview: sealed?.preview ?? {} };
      }

      const before = await lockConfig(tx, v.configId, v.expectedUpdatedAt ?? "");
      if (before.channel !== v.channel || before.sandbox !== sandbox) throw notificationConfigError("channel");
      // The provider is part of the AAD context and of the routing: remove and re-add to switch.
      if (before.provider !== provider) throw notificationConfigError("provider");
      if (!sandbox && !secrets && !before.has_secret) throw notificationConfigError("secrets");
      const sealed = secrets ? sealChannelSecrets({ tenantId, configId: v.configId, channel: v.channel, provider }, secrets) : null;
      await tx.execute(sql`
        update public.notification_channel_configs set display_name = ${v.displayName}, target = ${JSON.stringify(target)}::jsonb
          ${sealed ? sql`, credentials_ciphertext = decode(${sealed.ciphertext.toString("hex")}, 'hex'), credentials_key_version = ${sealed.keyVersion}::smallint,
            credentials_preview = ${JSON.stringify(sealed.preview)}::jsonb, credentials_updated_at = now()` : sql``}
        where id = ${v.configId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertChannelSaved,
        entityType: "notification_channel",
        entityId: v.configId,
        before: { provider: before.provider, display_name: before.display_name, target: before.target },
        after: { provider, display_name: v.displayName, target },
      });
      if (sealed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.alertChannelCredentialUpdated,
          entityType: "notification_channel",
          entityId: v.configId,
          summary: `Replaced ${v.channel} credentials`,
          metadata: { fields: Object.keys(secrets ?? {}), preview: sealed.preview, key_version: sealed.keyVersion },
        });
      }
      return { configId: v.configId, credentialsPreview: sealed?.preview ?? {} };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return alertsFailure(err, "alerts-channel-save");
  }
}

export async function setNotificationChannelStatusAction(input: z.input<typeof channelStatusSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("alerts.manage", "alerts.channel.status");
  if (!guard.ok) return guard.failure;
  const parsed = channelStatusSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const before = await lockConfig(tx, v.configId, v.expectedUpdatedAt);
      await tx.execute(sql`update public.notification_channel_configs set status = ${v.status} where id = ${v.configId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertChannelSaved,
        entityType: "notification_channel",
        entityId: v.configId,
        before: { status: before.status },
        after: { status: v.status },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return alertsFailure(err, "alerts-channel-status");
  }
}

/** Removes the channel and its encrypted secrets; queued sends for it are deleted with it. */
export async function removeNotificationChannelAction(input: z.input<typeof channelRefSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("alerts.manage", "alerts.channel.remove");
  if (!guard.ok) return guard.failure;
  const parsed = channelRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const before = await lockConfig(tx, v.configId, v.expectedUpdatedAt);
      await tx.execute(sql`delete from public.notification_channel_configs where id = ${v.configId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertChannelRemoved,
        entityType: "notification_channel",
        entityId: v.configId,
        before: { channel: before.channel, provider: before.provider, sandbox: before.sandbox, status: before.status },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return alertsFailure(err, "alerts-channel-remove");
  }
}

// ---------------------------------------------------------------------------
// Web Push subscriptions (own device, any member)
// ---------------------------------------------------------------------------
export async function subscribePushAction(
  input: z.input<typeof pushSubscribeSchema>
): Promise<ActionResultWith<{ subscriptionId: string | null; alreadyRegistered: boolean }>> {
  const guard = await guardTenantAction("alerts.view", "alerts.push.subscribe");
  if (!guard.ok) return guard.failure;
  const parsed = pushSubscribeSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const endpoint = checkPushEndpoint(v.endpoint);
  if (!endpoint.ok) return { ok: false, error: "invalid_input", fieldErrors: { endpoint: [endpoint.reason] } };
  try {
    const data = await withTenant(async (tx) => {
      const key = await tx.execute<{ k: string | null }>(sql`select app.notify_push_public_key() as k`);
      if (!key[0]?.k) throw Object.assign(new Error("web push not configured"), { code: "OM070", detail: "web_push" });
      const tenantId = await currentTenantId(tx);
      const userId = await currentUserId(tx);
      const subscriptionId = randomUUID();
      const sealed = sealPushSubscription({ tenantId, subscriptionId, userId }, { endpoint: v.endpoint, p256dh: v.keys.p256dh, auth: v.keys.auth });
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.push_subscriptions (id, tenant_id, endpoint_hash, endpoint_host, label, ciphertext, key_version)
        values (${subscriptionId}::uuid, ${tenantId}::uuid, ${pushEndpointHash(v.endpoint)}, ${endpoint.url.hostname.toLowerCase()},
          ${v.label}, decode(${sealed.ciphertext.toString("hex")}, 'hex'), ${sealed.keyVersion}::smallint)
        on conflict (tenant_id, endpoint_hash) do nothing
        returning id`);
      const id = rows[0]?.id ?? null;
      if (id) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.alertPushSubscribed,
          entityType: "push_subscription",
          entityId: id,
          after: { endpoint_host: endpoint.url.hostname.toLowerCase(), label: v.label },
        });
      }
      return { subscriptionId: id, alreadyRegistered: id === null };
    });
    return { ok: true, data };
  } catch (err) {
    return alertsFailure(err, "alerts-push-subscribe");
  }
}

export async function unsubscribePushAction(input: z.input<typeof pushUnsubscribeSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("alerts.view", "alerts.push.unsubscribe");
  if (!guard.ok) return guard.failure;
  const parsed = pushUnsubscribeSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    await withTenant(async (tx) => {
      // RLS (push_subscriptions_own) limits this to the caller's own devices.
      const rows = await tx.execute<{ endpoint_host: string }>(sql`
        delete from public.push_subscriptions where id = ${parsed.data.subscriptionId}::uuid returning endpoint_host`);
      if (!rows[0]) throw notFound();
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertPushUnsubscribed,
        entityType: "push_subscription",
        entityId: parsed.data.subscriptionId,
        before: { endpoint_host: rows[0].endpoint_host },
      });
    });
    return { ok: true };
  } catch (err) {
    return alertsFailure(err, "alerts-push-unsubscribe");
  }
}

// ---------------------------------------------------------------------------
// Marketplace webhook verification secret (channels.manage)
// ---------------------------------------------------------------------------
/**
 * Generates (Flipkart / WooCommerce) or stores a pasted (Shopify admin key) webhook verification
 * secret. Sealed in Node, stored through the definer RPC (app_runtime has no column grant on the
 * ciphertext). A generated value is returned exactly once.
 */
export async function rotateMarketplaceWebhookSecretAction(
  input: z.input<typeof webhookSecretSchema>
): Promise<ActionResultWith<{ secret: string | null; webhookPath: string; updatedAt: string }>> {
  const guard = await guardTenantAction("channels.manage", "marketplace.webhook_secret.rotate");
  if (!guard.ok) return guard.failure;
  const parsed = webhookSecretSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const conn = await tx.execute<{ channel: string }>(sql`
        select channel from public.channel_connections where id = ${v.connectionId}::uuid and channel in ('flipkart', 'shopify', 'woocommerce')`);
      const channel = conn[0]?.channel;
      if (!channel) throw notFound();
      const tenantId = await currentTenantId(tx);
      const sealed = v.secret
        ? { plain: null, ...sealMarketplaceWebhookSecret(tenantId, v.connectionId, channel, v.secret) }
        : createMarketplaceWebhookSecret(tenantId, v.connectionId, channel);
      const rows = await tx.execute<{ at: string }>(sql`
        select app.rpc_channel_webhook_secret_set(${v.connectionId}::uuid, decode(${sealed.ciphertext.toString("hex")}, 'hex'), ${sealed.keyVersion}::smallint)::text as at`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceWebhookSecretRotated,
        entityType: "channel_connection",
        entityId: v.connectionId,
        summary: `Replaced the ${channel} webhook verification key`,
        metadata: { channel, source: v.secret ? "pasted" : "generated", key_version: sealed.keyVersion },
      });
      return { secret: sealed.plain, webhookPath: `/api/webhooks/marketplace/${channel}/${v.connectionId}`, updatedAt: rows[0]?.at ?? "" };
    });
    revalidatePath("/integrations", "layout");
    return { ok: true, data };
  } catch (err) {
    return alertsFailure(err, "marketplace-webhook-secret");
  }
}

// ---------------------------------------------------------------------------
// Sandbox Simulator (sandbox workspaces only; enforced in SQL with OM072)
// ---------------------------------------------------------------------------
export async function simulateNotificationAction(
  input: z.input<typeof simulateSchema>
): Promise<ActionResultWith<{ emitted: number; delivery: NotificationRunSummary | null }>> {
  const guard = await guardTenantAction("alerts.sandbox", "alerts.sandbox.simulate");
  if (!guard.ok) return guard.failure;
  const parsed = simulateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const { emitted, tenantId } = await withTenant(async (tx) => {
      const rows = await tx.execute<{ n: number }>(sql`
        select app.rpc_notification_simulate(${v.scenario}, ${v.channel}, ${v.count ?? null}::int) as n`);
      const n = rows[0]?.n ?? 0;
      await logAction(tx, {
        action: AUDIT_ACTIONS.alertSandboxTriggered,
        entityType: "notification",
        summary: `Simulated ${v.scenario} (${n})`,
        metadata: { scenario: v.scenario, channel: v.channel, count: n },
      });
      return { emitted: n, tenantId: await currentTenantId(tx) };
    });
    // Deliver this workspace's sandbox sends now (simulators only; live configs wait for the cron).
    let delivery: NotificationRunSummary | null = null;
    try {
      delivery = await runNotificationWorker({ tenantId, sandboxOnly: true, limit: 25 });
    } catch (err) {
      if (!(err instanceof SyncWorkerNotConfiguredError)) throw err;
      console.warn("[action:alerts-simulate] sync worker not configured; sandbox sends wait for the cron worker");
    }
    refresh();
    return { ok: true, data: { emitted, delivery } };
  } catch (err) {
    return alertsFailure(err, "alerts-simulate");
  }
}
