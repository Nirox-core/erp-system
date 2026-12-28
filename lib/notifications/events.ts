/**
 * Phase 7 event catalog (pure). Mirrors the SQL helpers in
 * supabase/migrations/20251225000023_phase7_realtime_alerts.sql and 20251226000025 (risk.*), 20251227000026 (ai.*), 20260102000033 (security.*), 20260105000036 (inventory.expir*), 20260112000043 (order.label_ready) (app.notify_event_roles,
 * app.notify_event_severity, app.notify_list_link). The database is the source of truth for who
 * sees a row (RLS on audience_roles / audience_user_ids); these helpers keep UI and tests in step.
 */
import type { MembershipRole } from "../../types/index.ts";

export const NOTIFICATION_EVENT_TYPES = [
  "order.created",
  "order.cancelled",
  "order.sla_warning",
  "order.label_ready",
  "return.created",
  "inventory.low_stock",
  "inventory.expiring_soon",
  "inventory.expired",
  "sync.failed",
  "quote.accepted",
  "quote.revision_requested",
  "quote.margin_approval_needed",
  "crm.followup_due",
  "ndr.action_needed",
  "risk.dead_stock",
  "risk.single_supplier",
  "risk.overdue_receivable",
  "risk.weight_discrepancy",
  "risk.sync_failures",
  "ai.digest_ready",
  "security.alert",
] as const;
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export const NOTIFICATION_CHANNELS = ["email", "slack", "telegram", "web_push", "whatsapp", "sms"] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

/** Metered: counted against plans.whatsapp_credits_monthly (usage_counters 'metered_messages'). */
export const METERED_CHANNELS: readonly NotificationChannel[] = ["whatsapp", "sms"];
/** One message per workspace (shared destination), not one per member. */
export const WORKSPACE_CHANNELS: readonly NotificationChannel[] = ["slack", "telegram"];

export const NOTIFICATION_SEVERITIES = ["info", "warning", "critical"] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];

export function isNotificationEventType(value: unknown): value is NotificationEventType {
  return typeof value === "string" && (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(value);
}

export function isNotificationChannel(value: unknown): value is NotificationChannel {
  return typeof value === "string" && (NOTIFICATION_CHANNELS as readonly string[]).includes(value);
}

export function isMeteredChannel(channel: NotificationChannel): boolean {
  return METERED_CHANNELS.includes(channel);
}

const MANAGERS: readonly MembershipRole[] = ["tenant_admin", "operations_manager"];
const OPS_FLOOR: readonly MembershipRole[] = ["tenant_admin", "operations_manager", "warehouse_staff"];

/** Default roles per event (sales reps only ever through audience_user_ids: their own records). */
export function eventRoles(event: NotificationEventType): readonly MembershipRole[] {
  switch (event) {
    case "order.created":
    case "order.cancelled":
    case "order.sla_warning":
      return ["tenant_admin", "operations_manager", "warehouse_staff", "viewer"];
    case "order.label_ready":
    case "return.created":
    case "inventory.low_stock":
    case "inventory.expiring_soon":
    case "inventory.expired":
      return OPS_FLOOR;
    case "ndr.action_needed":
    case "sync.failed":
    case "quote.accepted":
    case "quote.revision_requested":
    case "quote.margin_approval_needed":
    case "risk.dead_stock":
    case "risk.single_supplier":
    case "risk.overdue_receivable":
    case "risk.weight_discrepancy":
    case "risk.sync_failures":
    case "ai.digest_ready":
      return MANAGERS;
    case "security.alert":
      return ["tenant_admin"];
    case "crm.followup_due":
      return [];
  }
}

export function eventSeverity(event: NotificationEventType): NotificationSeverity {
  if (event === "order.cancelled" || event === "ndr.action_needed") return "critical";
  if (event === "order.created" || event === "order.label_ready" || event === "quote.accepted" || event === "ai.digest_ready") return "info";
  return "warning";
}

/** Same predicate as the RESTRICTIVE RLS policy `notifications_audience`. */
export function canSeeNotification(
  viewer: { role: MembershipRole; userId: string },
  row: { audienceRoles: readonly string[]; audienceUserIds: readonly string[] }
): boolean {
  return row.audienceRoles.includes(viewer.role) || row.audienceUserIds.includes(viewer.userId);
}

/**
 * Deep links: the exact drawer query params of the Phase 3-6.6 pages.
 * (orders ?orderId=, quotations ?quotationId=, catalog ?productId=, logistics ?shipmentId=,
 * NDR ?caseId=, sync workbench ?connectionId=, CRM ?lead= / ?account=, deals ?deal=).
 */
export const DEEP_LINKS = {
  order: (id: string) => `/orders?orderId=${id}`,
  orderSearch: (externalId: string) => `/orders?q=${encodeURIComponent(externalId)}`,
  quotation: (id: string) => `/quotations?quotationId=${id}`,
  product: (id: string) => `/catalog?productId=${id}`,
  shipment: (id: string) => `/logistics?shipmentId=${id}`,
  ndrCase: (id: string) => `/logistics/ndr?caseId=${id}`,
  syncConnection: (id: string) => `/integrations/sync?connectionId=${id}`,
  crmLead: (id: string) => `/crm?lead=${id}`,
  crmDeal: (id: string) => `/crm/deals?deal=${id}`,
  b2bAccount: (id: string) => `/crm?account=${id}`,
} as const;

/** Filtered list a surge summary links to (mirrors app.notify_list_link). */
export function listLink(event: NotificationEventType, channel?: string | null): string {
  switch (event) {
    case "order.created":
      return channel && /^[a-z0-9_]{1,40}$/.test(channel) ? `/orders?channel=${channel}` : "/orders";
    case "order.cancelled":
      return "/orders?status=cancelled";
    case "order.sla_warning":
      return "/orders?sla=due_soon";
    case "order.label_ready":
      return "/logistics/packing";
    case "return.created":
      return "/orders?status=return_rto";
    case "inventory.low_stock":
      return "/inventory?lowStockOnly=1";
    case "inventory.expiring_soon":
      return "/inventory?expiry=expiring_soon";
    case "inventory.expired":
      return "/inventory?expiry=expired";
    case "sync.failed":
      return "/integrations/sync";
    case "quote.accepted":
      return "/quotations?status=accepted";
    case "quote.revision_requested":
      return "/quotations?status=revision_requested";
    case "quote.margin_approval_needed":
      return "/quotations?status=pending_margin_approval";
    case "crm.followup_due":
      return "/crm";
    case "ndr.action_needed":
      return "/logistics/ndr";
    case "risk.dead_stock":
      return "/inventory";
    case "risk.single_supplier":
      return "/procurement/suppliers";
    case "risk.overdue_receivable":
      return "/b2b";
    case "risk.weight_discrepancy":
      return "/reconciliation/freight";
    case "risk.sync_failures":
      return "/integrations/sync";
    case "ai.digest_ready":
      return "/ai/digests";
    case "security.alert":
      return "/settings/security-events";
  }
}

/** Same rule as notifications_deep_link_check: a same-origin path, never `//host` or a scheme. */
export function isSafeDeepLink(link: unknown): link is string {
  return (
    typeof link === "string" &&
    link.length <= 300 &&
    /^\/[A-Za-z0-9/_?=&%.:-]*$/.test(link) &&
    !link.startsWith("//")
  );
}
