import { bigint, boolean, integer, jsonb, pgTable, primaryKey, text, time, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Phase 7 Drizzle mirror of supabase/migrations/20251225000023_phase7_realtime_alerts.sql (SQL is
 * the source of truth: RLS, guards, CHECKs, column grants). Only columns app_runtime may SELECT are
 * declared. Intentionally absent:
 *   notification_channel_configs.credentials_ciphertext / credentials_key_version / credentials_preview
 *     (preview: app.notify_channel_previews(), managers only),
 *   push_subscriptions.endpoint_hash / ciphertext / key_version,
 *   channel_connections.webhook_secret_ciphertext / webhook_secret_key_version,
 *   notifications.dedupe_key, notification_delivery_logs.provider_response,
 *   notification_outbox lease / idempotency columns.
 * Writes go through server actions (sealed in Node) or definer RPCs, never a generic `db.insert()`.
 */
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const notifications = pgTable("notifications", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  eventType: text("event_type").notNull(),
  entityType: text("entity_type"),
  entityId: uuid("entity_id"),
  sourceChannel: text("source_channel"),
  externalOrderId: text("external_order_id"),
  title: text("title").notNull(),
  body: text("body"),
  deepLink: text("deep_link"),
  severity: text("severity").notNull(),
  audienceRoles: text("audience_roles").array().notNull(),
  audienceUserIds: uuid("audience_user_ids").array().notNull(),
  payload: jsonb("payload").notNull(),
  isBatch: boolean("is_batch").notNull(),
  batchOf: uuid("batch_of"),
  batchCount: integer("batch_count"),
  batchWindowEnd: ts("batch_window_end"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const notificationReads = pgTable(
  "notification_reads",
  {
    tenantId: uuid("tenant_id").notNull(),
    userId: uuid("user_id").notNull(),
    notificationId: uuid("notification_id").notNull(),
    readAt: ts("read_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.userId, t.notificationId] })]
);

export const notificationRules = pgTable("notification_rules", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  eventType: text("event_type").notNull(),
  enabled: boolean("enabled").notNull(),
  channels: text("channels").array().notNull(),
  audienceRoles: text("audience_roles").array().notNull(),
  inApp: boolean("in_app").notNull(),
  bypassQuietHours: boolean("bypass_quiet_hours").notNull(),
  createdBy: uuid("created_by"),
  updatedBy: uuid("updated_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const notificationSettings = pgTable("notification_settings", {
  tenantId: uuid("tenant_id").primaryKey(),
  quietHoursEnabled: boolean("quiet_hours_enabled").notNull(),
  quietStart: time("quiet_start"),
  quietEnd: time("quiet_end"),
  quietAllowCritical: boolean("quiet_allow_critical").notNull(),
  surgeEnabled: boolean("surge_enabled").notNull(),
  surgeThreshold: integer("surge_threshold").notNull(),
  surgeWindowSeconds: integer("surge_window_seconds").notNull(),
  paymentRemindersEnabled: boolean("payment_reminders_enabled").notNull(),
  updatedBy: uuid("updated_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const userNotificationPreferences = pgTable("user_notification_preferences", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  mutedChannels: jsonb("muted_channels").notNull(),
  chimeEnabled: boolean("chime_enabled").notNull(),
  toastEnabled: boolean("toast_enabled").notNull(),
  phoneE164: text("phone_e164"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const notificationChannelConfigs = pgTable("notification_channel_configs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  channel: text("channel").notNull(),
  provider: text("provider").notNull(),
  sandbox: boolean("sandbox").notNull(),
  status: text("status").notNull(),
  displayName: text("display_name"),
  target: jsonb("target").notNull(),
  credentialsUpdatedAt: ts("credentials_updated_at"),
  lastErrorCode: text("last_error_code"),
  lastErrorAt: ts("last_error_at"),
  lastUsedAt: ts("last_used_at"),
  createdBy: uuid("created_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  endpointHost: text("endpoint_host").notNull(),
  label: text("label"),
  lastUsedAt: ts("last_used_at"),
  createdAt: ts("created_at").notNull(),
});

export const notificationOutbox = pgTable("notification_outbox", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  notificationId: uuid("notification_id").notNull(),
  channel: text("channel").notNull(),
  recipientUserId: uuid("recipient_user_id"),
  metered: boolean("metered").notNull(),
  status: text("status").notNull(),
  deferredReason: text("deferred_reason"),
  attempts: integer("attempts").notNull(),
  runAfter: ts("run_after").notNull(),
  lastErrorCode: text("last_error_code"),
  createdAt: ts("created_at").notNull(),
  completedAt: ts("completed_at"),
});

export const notificationDeliveryLogs = pgTable("notification_delivery_logs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  notificationId: uuid("notification_id"),
  outboxId: uuid("outbox_id"),
  channel: text("channel").notNull(),
  status: text("status").notNull(),
  recipientUserId: uuid("recipient_user_id"),
  provider: text("provider"),
  sandbox: boolean("sandbox").notNull(),
  attempt: integer("attempt"),
  durationMs: integer("duration_ms"),
  errorCode: text("error_code"),
  createdAt: ts("created_at").notNull(),
});

export const marketplaceWebhookEvents = pgTable("marketplace_webhook_events", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  channelConnectionId: uuid("channel_connection_id").notNull(),
  channel: text("channel").notNull(),
  externalEventId: text("external_event_id").notNull(),
  topic: text("topic").notNull(),
  eventType: text("event_type"),
  externalOrderId: text("external_order_id"),
  occurredAt: ts("occurred_at"),
  notificationId: uuid("notification_id"),
  receivedAt: ts("received_at").notNull(),
});
