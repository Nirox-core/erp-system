import type { NotificationDTO, NotificationPayloadDTO } from "@/lib/notifications/dto";
import type { NotificationEventType, NotificationSeverity } from "@/lib/notifications/events";
import { isSafeDeepLink } from "@/lib/notifications/events";

export function severityTone(severity: NotificationSeverity): "default" | "warning" | "critical" {
  if (severity === "critical") return "critical";
  if (severity === "warning") return "warning";
  return "default";
}

export function safeNotificationLink(dto: Pick<NotificationDTO, "deepLink">): string | null {
  return dto.deepLink && isSafeDeepLink(dto.deepLink) ? dto.deepLink : null;
}

export function payloadSummary(payload: NotificationPayloadDTO, locale: string): string | null {
  const parts: string[] = [];
  if (payload.channel) parts.push(payload.channel.replace(/_/g, " "));
  if (payload.orderNumber) parts.push(payload.orderNumber);
  if (payload.quoteNumber) parts.push(payload.quoteNumber);
  if (payload.sku) parts.push(payload.sku);
  if (payload.count !== undefined) parts.push(String(payload.count));
  if (payload.amount && payload.currency) {
    parts.push(
      new Intl.NumberFormat(locale, { style: "currency", currency: payload.currency, maximumFractionDigits: 2 }).format(
        Number(payload.amount)
      )
    );
  }
  if (payload.slaDueAt) parts.push(payload.slaDueAt);
  return parts.length ? parts.join(" · ") : null;
}

export function eventTypeLabelKey(eventType: NotificationEventType): string {
  return `eventTypes.${eventType}`;
}