/**
 * Notification dedupe keys (pure). Mirrors app.tg_notifications_normalize(): order-scoped events
 * that carry a marketplace order id get ONE canonical key per (event, channel, external order id),
 * so a webhook, an SQS redelivery, a poll and the ingestion trigger all collapse onto one row.
 * Everything else keys on the entity (plus a suffix for repeatable events, e.g. quote revisions).
 */
import type { NotificationEventType } from "./events.ts";

const ORDER_SCOPED: readonly NotificationEventType[] = ["order.created", "order.cancelled", "return.created"];

export function notificationDedupeKey(input: {
  eventType: NotificationEventType;
  sourceChannel?: string | null;
  externalOrderId?: string | null;
  entityId?: string | null;
  suffix?: string | null;
}): string {
  if (ORDER_SCOPED.includes(input.eventType) && input.sourceChannel && input.externalOrderId) {
    return `${input.eventType}:${input.sourceChannel}:${input.externalOrderId}`;
  }
  const base = input.entityId ?? input.externalOrderId;
  if (!base) throw new Error("A dedupe key needs an entity id or an external reference");
  return input.suffix ? `${input.eventType}:${base}:${input.suffix}` : `${input.eventType}:${base}`;
}

/** Outbox idempotency key: one external send per notification, channel and recipient. */
export function outboxKey(notificationId: string, channel: string, recipient?: { userId?: string; pushSubscriptionId?: string }): string {
  const n = notificationId.replace(/-/g, "");
  if (recipient?.pushSubscriptionId) return `nt:${n}:wp:${recipient.pushSubscriptionId.replace(/-/g, "")}`;
  if (recipient?.userId) return `nt:${n}:${channel}:${recipient.userId.replace(/-/g, "")}`;
  return `nt:${n}:${channel}`;
}
