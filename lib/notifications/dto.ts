/**
 * Notification DTOs (pure). Rows reach the client only through these mappers:
 *   - payload keys are allow-listed (unknown keys are dropped),
 *   - money (amount / currency / per-currency totals) is kept only for roles with
 *     `orders.view_money` (warehouse staff never see order values, even in a surge summary),
 *   - deep links must pass the same same-origin rule as the DB CHECK.
 */
import type { MembershipRole } from "../../types/index.ts";
import { isNotificationEventType, isSafeDeepLink, type NotificationEventType, type NotificationSeverity } from "./events.ts";

/** Roles allowed to see order money in alerts (mirror of PERMISSIONS["orders.view_money"]). */
const MONEY_ROLES: readonly MembershipRole[] = ["tenant_admin", "operations_manager", "sales_rep", "viewer"];

export type NotificationPayloadDTO = {
  channel?: string;
  orderNumber?: string;
  quoteNumber?: string;
  revision?: number;
  sku?: string;
  warehouseCode?: string;
  alertType?: string;
  available?: string;
  threshold?: string;
  awb?: string;
  reasonCode?: string;
  jobType?: string;
  errorCode?: string;
  slaDueAt?: string;
  dueAt?: string;
  count?: number;
  channels?: string[];
  windowSeconds?: number;
  sandbox?: boolean;
  via?: string;
  /** Money: only for roles with orders.view_money. Decimal strings, never floats. */
  amount?: string;
  currency?: string;
  totals?: { currency: string; amount: string }[];
};

export type NotificationDTO = {
  id: string;
  seq: number;
  eventType: NotificationEventType;
  severity: NotificationSeverity;
  title: string;
  body: string | null;
  deepLink: string | null;
  sourceChannel: string | null;
  externalOrderId: string | null;
  entityType: string | null;
  entityId: string | null;
  isBatch: boolean;
  batchCount: number | null;
  batchWindowEnd: string | null;
  createdAt: string;
  read: boolean;
  payload: NotificationPayloadDTO;
};

export type NotificationRow = {
  id: string;
  seq: number | string;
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
  batch_window_end: string | null;
  created_at: string;
  read: boolean;
  payload: unknown;
};

const SHORT = /^[\x20-\x7e]{1,120}$/;
const DECIMAL = /^-?\d{1,14}(\.\d{1,4})?$/;
const CURRENCY = /^[A-Z]{3}$/;
const SLUG = /^[a-z0-9_]{1,40}$/;

const STRING_KEYS = [
  ["channel", "channel", SLUG],
  ["order_number", "orderNumber", SHORT],
  ["quote_number", "quoteNumber", SHORT],
  ["sku", "sku", SHORT],
  ["warehouse_code", "warehouseCode", SHORT],
  ["alert_type", "alertType", SLUG],
  ["available", "available", DECIMAL],
  ["threshold", "threshold", DECIMAL],
  ["awb", "awb", SHORT],
  ["reason_code", "reasonCode", SHORT],
  ["job_type", "jobType", SLUG],
  ["error_code", "errorCode", SLUG],
  ["sla_due_at", "slaDueAt", SHORT],
  ["due_at", "dueAt", SHORT],
  ["via", "via", SLUG],
] as const;

function intIn(v: unknown, max: number): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;
}

export function canSeeAlertMoney(role: MembershipRole | null | undefined): boolean {
  return !!role && MONEY_ROLES.includes(role);
}

export function toPayloadDTO(raw: unknown, role: MembershipRole | null | undefined): NotificationPayloadDTO {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: NotificationPayloadDTO = {};
  for (const [from, to, pattern] of STRING_KEYS) {
    const v = src[from];
    if (typeof v === "string" && pattern.test(v)) (out as Record<string, unknown>)[to] = v;
  }
  const revision = intIn(src.revision, 10_000);
  if (revision !== undefined) out.revision = revision;
  const count = intIn(src.count, 1_000_000);
  if (count !== undefined) out.count = count;
  const windowSeconds = intIn(src.window_seconds, 86_400);
  if (windowSeconds !== undefined) out.windowSeconds = windowSeconds;
  if (src.sandbox === true) out.sandbox = true;
  if (Array.isArray(src.channels)) {
    const channels = src.channels.filter((c): c is string => typeof c === "string" && SLUG.test(c)).slice(0, 20);
    if (channels.length) out.channels = channels;
  }
  if (canSeeAlertMoney(role)) {
    if (typeof src.amount === "string" && DECIMAL.test(src.amount) && typeof src.currency === "string" && CURRENCY.test(src.currency)) {
      out.amount = src.amount;
      out.currency = src.currency;
    }
    if (src.totals && typeof src.totals === "object" && !Array.isArray(src.totals)) {
      const totals = Object.entries(src.totals as Record<string, unknown>)
        .filter((e): e is [string, string] => CURRENCY.test(e[0]) && typeof e[1] === "string" && DECIMAL.test(e[1]))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, 20)
        .map(([currency, amount]) => ({ currency, amount }));
      if (totals.length) out.totals = totals;
    }
  }
  return out;
}

export function toNotificationDTO(row: NotificationRow, role: MembershipRole | null | undefined): NotificationDTO | null {
  if (!isNotificationEventType(row.event_type)) return null;
  const severity: NotificationSeverity = row.severity === "critical" || row.severity === "warning" ? row.severity : "info";
  const seq = typeof row.seq === "number" ? row.seq : Number(row.seq);
  return {
    id: row.id,
    seq: Number.isSafeInteger(seq) ? seq : 0,
    eventType: row.event_type,
    severity,
    title: row.title,
    body: row.body,
    deepLink: isSafeDeepLink(row.deep_link) ? row.deep_link : null,
    sourceChannel: row.source_channel,
    externalOrderId: row.external_order_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    isBatch: row.is_batch,
    batchCount: row.batch_count,
    batchWindowEnd: row.batch_window_end,
    createdAt: row.created_at,
    read: row.read,
    payload: toPayloadDTO(row.payload, role),
  };
}
