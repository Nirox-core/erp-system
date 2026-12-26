import "server-only";

import { sql } from "drizzle-orm";

import { withTenant, type DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { can } from "@/lib/auth/rbac";
import { toNotificationDTO, type NotificationDTO } from "@/lib/notifications/dto";
import { NOTIFICATION_EVENT_TYPES, type NotificationEventType } from "@/lib/notifications/events";
import { isMembershipRole, type MembershipRole } from "@/types";

/**
 * Phase 7 reads. Every query runs inside withTenant()/withVerifiedTenant(): RLS restricts rows to
 * the verified tenant, the RESTRICTIVE `notifications_audience` policy to the caller's role / own
 * records, and `notification_reads_own` to the caller's receipts. No tenant or user id parameter.
 *
 * Feed rule: surge members are hidden behind their summary row when the caller can see that
 * summary (so the bell shows "12 new orders" once instead of twelve rows).
 */
type FeedDbRow = {
  id: string;
  seq: string | number;
  event_type: string;
  severity: string;
  title: string;
  body: string | null;
  deep_link: string | null;
  source_channel: string | null;
  external_order_id: string | null;
  entity_type: string | null;
  entity_id: string | null;
  is_batch: boolean;
  batch_count: number | null;
  batch_window_end: DbTimestamp | null;
  created_at: DbTimestamp;
  read: boolean;
  payload: unknown;
};

const FEED_COLUMNS = sql`
  n.id, n.seq, n.event_type, n.severity, n.title, n.body, n.deep_link, n.source_channel, n.external_order_id,
  n.entity_type, n.entity_id, n.is_batch, n.batch_count, n.batch_window_end, n.created_at, n.payload,
  exists (select 1 from public.notification_reads r where r.tenant_id = n.tenant_id and r.notification_id = n.id) as read`;

const FEED_VISIBLE = sql`(n.batch_of is null or not exists (
  select 1 from public.notifications b where b.tenant_id = n.tenant_id and b.id = n.batch_of))`;

export async function currentDbRole(tx: DbTx): Promise<MembershipRole | null> {
  const rows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
  const role = rows[0]?.role;
  return isMembershipRole(role) ? role : null;
}

function mapRows(rows: FeedDbRow[], role: MembershipRole | null): NotificationDTO[] {
  const out: NotificationDTO[] = [];
  for (const r of rows) {
    const dto = toNotificationDTO(
      { ...r, created_at: toIso(r.created_at), batch_window_end: toIso(r.batch_window_end) },
      role
    );
    if (dto) out.push(dto);
  }
  return out;
}

/** Newest first; `beforeSeq` pages backwards. */
export async function selectFeed(tx: DbTx, opts: { beforeSeq?: number; limit: number; unreadOnly?: boolean }): Promise<NotificationDTO[]> {
  const role = await currentDbRole(tx);
  const limit = Math.min(Math.max(Math.trunc(opts.limit), 1), 100);
  const rows = await tx.execute<FeedDbRow>(sql`
    select ${FEED_COLUMNS}
    from public.notifications n
    where ${FEED_VISIBLE}
      ${opts.beforeSeq !== undefined ? sql`and n.seq < ${opts.beforeSeq}` : sql``}
      ${opts.unreadOnly ? sql`and not exists (select 1 from public.notification_reads r where r.tenant_id = n.tenant_id and r.notification_id = n.id)` : sql``}
    order by n.seq desc
    limit ${limit}`);
  return mapRows(rows, role);
}

/**
 * Cursor read of the alert check: rows (new or re-sequenced surge summaries) with seq > cursor, oldest first.
 * Short single statement; the caller holds no transaction between polls.
 */
export async function selectAfter(tx: DbTx, afterSeq: number, limit: number): Promise<NotificationDTO[]> {
  const role = await currentDbRole(tx);
  const rows = await tx.execute<FeedDbRow>(sql`
    select ${FEED_COLUMNS}
    from public.notifications n
    where n.seq > ${afterSeq} and ${FEED_VISIBLE}
    order by n.seq asc
    limit ${Math.min(Math.max(Math.trunc(limit), 1), 200)}`);
  return mapRows(rows, role);
}

export async function selectLatestSeq(tx: DbTx): Promise<number> {
  const rows = await tx.execute<{ seq: string | number | null }>(sql`select max(n.seq) as seq from public.notifications n`);
  const v = Number(rows[0]?.seq ?? 0);
  return Number.isSafeInteger(v) ? v : 0;
}

/** Unread badge: last 30 days, same visibility rule as the feed. */
export async function selectUnreadCount(tx: DbTx): Promise<number> {
  const rows = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from public.notifications n
    where n.created_at > now() - interval '30 days' and ${FEED_VISIBLE}
      and not exists (select 1 from public.notification_reads r where r.tenant_id = n.tenant_id and r.notification_id = n.id)`);
  return rows[0]?.n ?? 0;
}

export type NotificationFeed = { items: NotificationDTO[]; unreadCount: number; latestSeq: number };

export async function getNotificationFeed(opts: { beforeSeq?: number; limit?: number; unreadOnly?: boolean } = {}): Promise<NotificationFeed> {
  return withTenant(async (tx) => {
    const items = await selectFeed(tx, { beforeSeq: opts.beforeSeq, limit: opts.limit ?? 30, unreadOnly: opts.unreadOnly });
    return { items, unreadCount: await selectUnreadCount(tx), latestSeq: await selectLatestSeq(tx) };
  });
}

// ---------------------------------------------------------------------------
// Preferences (own row only, RLS) and manager settings
// ---------------------------------------------------------------------------
export type MyNotificationPreferences = {
  mutedChannels: Partial<Record<NotificationEventType, string[]>>;
  chimeEnabled: boolean;
  toastEnabled: boolean;
  phoneE164: string | null;
  updatedAt: string | null;
};

export async function getMyNotificationPreferences(): Promise<MyNotificationPreferences> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{ muted_channels: unknown; chime_enabled: boolean; toast_enabled: boolean; phone_e164: string | null; updated_at: DbTimestamp }>(sql`
      select muted_channels, chime_enabled, toast_enabled, phone_e164, updated_at from public.user_notification_preferences limit 1`);
    const r = rows[0];
    const muted: Partial<Record<NotificationEventType, string[]>> = {};
    if (r?.muted_channels && typeof r.muted_channels === "object" && !Array.isArray(r.muted_channels)) {
      for (const [k, v] of Object.entries(r.muted_channels as Record<string, unknown>)) {
        if ((NOTIFICATION_EVENT_TYPES as readonly string[]).includes(k) && Array.isArray(v)) {
          muted[k as NotificationEventType] = v.filter((c): c is string => typeof c === "string");
        }
      }
    }
    return {
      mutedChannels: muted,
      chimeEnabled: r?.chime_enabled ?? true,
      toastEnabled: r?.toast_enabled ?? true,
      phoneE164: r?.phone_e164 ?? null,
      updatedAt: r ? toIso(r.updated_at) : null,
    };
  });
}

export type AlertRuleDTO = {
  id: string;
  eventType: NotificationEventType;
  enabled: boolean;
  inApp: boolean;
  channels: string[];
  audienceRoles: string[];
  bypassQuietHours: boolean;
  updatedAt: string;
};

export type AlertSettingsDTO = {
  quietHoursEnabled: boolean;
  quietStart: string | null;
  quietEnd: string | null;
  quietAllowCritical: boolean;
  surgeEnabled: boolean;
  surgeThreshold: number;
  surgeWindowSeconds: number;
  /** Scheduled overdue-payment e-mails to this workspace's customers. Off until turned on. */
  paymentRemindersEnabled: boolean;
  timezone: string;
  updatedAt: string | null;
};

export type ChannelConfigDTO = {
  id: string;
  channel: string;
  provider: string;
  sandbox: boolean;
  status: string;
  displayName: string | null;
  target: Record<string, unknown>;
  /** Masked (••••last4) previews from app.notify_channel_previews(); never the secret. */
  credentialsPreview: Record<string, string>;
  credentialsSet: boolean;
  credentialsUpdatedAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  lastUsedAt: string | null;
  updatedAt: string;
};

export type AlertAdminView = { rules: AlertRuleDTO[]; settings: AlertSettingsDTO; channels: ChannelConfigDTO[] };

/** Managers only: the RESTRICTIVE *_manager_scope policies return nothing to other roles. */
export async function getAlertAdminView(): Promise<AlertAdminView> {
  return withTenant(async (tx) => {
    const rules = await tx.execute<{ id: string; event_type: string; enabled: boolean; in_app: boolean; channels: string[]; audience_roles: string[]; bypass_quiet_hours: boolean; updated_at: DbTimestamp }>(sql`
      select id, event_type, enabled, in_app, channels, audience_roles, bypass_quiet_hours, updated_at
      from public.notification_rules order by event_type`);
    const settings = await tx.execute<{ quiet_hours_enabled: boolean; quiet_start: string | null; quiet_end: string | null; quiet_allow_critical: boolean; surge_enabled: boolean; surge_threshold: number; surge_window_seconds: number; payment_reminders_enabled: boolean; updated_at: DbTimestamp }>(sql`
      select quiet_hours_enabled, to_char(quiet_start, 'HH24:MI') as quiet_start, to_char(quiet_end, 'HH24:MI') as quiet_end,
             quiet_allow_critical, surge_enabled, surge_threshold, surge_window_seconds, payment_reminders_enabled, updated_at
      from public.notification_settings limit 1`);
    const tz = await tx.execute<{ timezone: string | null }>(sql`select timezone from public.tenants limit 1`);
    const configs = await tx.execute<{ id: string; channel: string; provider: string; sandbox: boolean; status: string; display_name: string | null; target: unknown; last_error_code: string | null; last_error_at: DbTimestamp | null; last_used_at: DbTimestamp | null; updated_at: DbTimestamp }>(sql`
      select id, channel, provider, sandbox, status, display_name, target, last_error_code, last_error_at, last_used_at, updated_at
      from public.notification_channel_configs order by channel`);
    const previews = configs.length
      ? await tx.execute<{ config_id: string; preview: unknown; credentials_set: boolean; credentials_updated_at: DbTimestamp | null }>(sql`
          select config_id, preview, credentials_set, credentials_updated_at from app.notify_channel_previews()`)
      : [];
    const byId = new Map(previews.map((p) => [p.config_id, p]));
    const s = settings[0];
    return {
      rules: rules
        .filter((r) => (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(r.event_type))
        .map((r) => ({
          id: r.id,
          eventType: r.event_type as NotificationEventType,
          enabled: r.enabled,
          inApp: r.in_app,
          channels: r.channels,
          audienceRoles: r.audience_roles,
          bypassQuietHours: r.bypass_quiet_hours,
          updatedAt: toIso(r.updated_at),
        })),
      settings: {
        quietHoursEnabled: s?.quiet_hours_enabled ?? false,
        quietStart: s?.quiet_start ?? null,
        quietEnd: s?.quiet_end ?? null,
        quietAllowCritical: s?.quiet_allow_critical ?? true,
        surgeEnabled: s?.surge_enabled ?? true,
        surgeThreshold: s?.surge_threshold ?? 5,
        surgeWindowSeconds: s?.surge_window_seconds ?? 300,
        paymentRemindersEnabled: s?.payment_reminders_enabled ?? false,
        timezone: tz[0]?.timezone ?? "UTC",
        updatedAt: s ? toIso(s.updated_at) : null,
      },
      channels: configs.map((c) => {
        const p = byId.get(c.id);
        const preview: Record<string, string> = {};
        if (p?.preview && typeof p.preview === "object" && !Array.isArray(p.preview)) {
          for (const [k, v] of Object.entries(p.preview as Record<string, unknown>)) {
            if (typeof v === "string" && v.startsWith("••••")) preview[k] = v;
          }
        }
        return {
          id: c.id,
          channel: c.channel,
          provider: c.provider,
          sandbox: c.sandbox,
          status: c.status,
          displayName: c.display_name,
          target: c.target && typeof c.target === "object" && !Array.isArray(c.target) ? (c.target as Record<string, unknown>) : {},
          credentialsPreview: preview,
          credentialsSet: p?.credentials_set ?? false,
          credentialsUpdatedAt: p ? toIso(p.credentials_updated_at) : null,
          lastErrorCode: c.last_error_code,
          lastErrorAt: toIso(c.last_error_at),
          lastUsedAt: toIso(c.last_used_at),
          updatedAt: toIso(c.updated_at),
        };
      }),
    };
  });
}

export type DeliveryLogDTO = {
  id: string;
  notificationId: string | null;
  channel: string;
  status: string;
  provider: string | null;
  sandbox: boolean;
  attempt: number | null;
  durationMs: number | null;
  errorCode: string | null;
  createdAt: string;
};

/** Managers only (RLS manager scope); provider_response is not selectable by app_runtime. */
export async function getDeliveryLogs(opts: { limit?: number; notificationId?: string } = {}): Promise<DeliveryLogDTO[]> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{ id: string; notification_id: string | null; channel: string; status: string; provider: string | null; sandbox: boolean; attempt: number | null; duration_ms: number | null; error_code: string | null; created_at: DbTimestamp }>(sql`
      select id, notification_id, channel, status, provider, sandbox, attempt, duration_ms, error_code, created_at
      from public.notification_delivery_logs
      ${opts.notificationId ? sql`where notification_id = ${opts.notificationId}::uuid` : sql``}
      order by created_at desc
      limit ${Math.min(Math.max(opts.limit ?? 50, 1), 200)}`);
    return rows.map((r) => ({
      id: r.id,
      notificationId: r.notification_id,
      channel: r.channel,
      status: r.status,
      provider: r.provider,
      sandbox: r.sandbox,
      attempt: r.attempt,
      durationMs: r.duration_ms,
      errorCode: r.error_code,
      createdAt: toIso(r.created_at),
    }));
  });
}

export type PushSubscriptionDTO = { id: string; endpointHost: string; label: string | null; lastUsedAt: string | null; createdAt: string };

export async function getMyPushSetup(): Promise<{ publicKey: string | null; subscriptions: PushSubscriptionDTO[] }> {
  return withTenant(async (tx) => {
    const key = await tx.execute<{ k: string | null }>(sql`select app.notify_push_public_key() as k`);
    const subs = await tx.execute<{ id: string; endpoint_host: string; label: string | null; last_used_at: DbTimestamp | null; created_at: DbTimestamp }>(sql`
      select id, endpoint_host, label, last_used_at, created_at from public.push_subscriptions order by created_at desc`);
    return {
      publicKey: key[0]?.k ?? null,
      subscriptions: subs.map((s) => ({ id: s.id, endpointHost: s.endpoint_host, label: s.label, lastUsedAt: toIso(s.last_used_at), createdAt: toIso(s.created_at) })),
    };
  });
}

export type MeteredQuota = { used: number; limit: number | null };

/**
 * WhatsApp + SMS share usage_counters.metered_messages for the current period. Managers only
 * (`alerts.manage`, role re-read from Postgres in the same transaction); other roles get null.
 * RLS on usage_counters scopes the row to the verified tenant.
 */
export async function getMeteredMessagingQuota(): Promise<MeteredQuota | null> {
  return withTenant(async (tx) => {
    const role = await currentDbRole(tx);
    if (!role || !can(role, "alerts.manage")) return null;
    const rows = await tx.execute<{ used_value: number | string; limit_value: number | string | null }>(sql`
      select u.used_value, u.limit_value
      from public.usage_counters u
      where u.metric_key = 'metered_messages'
        and u.period_start <= now() and u.period_end > now()
      limit 1`);
    const row = rows[0];
    return { used: Number(row?.used_value ?? 0), limit: row?.limit_value === null || row?.limit_value === undefined ? null : Number(row.limit_value) };
  });
}
