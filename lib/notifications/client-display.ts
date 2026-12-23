import { formatRelative } from "@/lib/format";
import type { NotificationDTO, NotificationPayloadDTO } from "@/lib/notifications/dto";
import type { NotificationChannel, NotificationEventType, NotificationSeverity } from "@/lib/notifications/events";
import type { NotificationProvider } from "@/lib/notifications/providers";
import { isSafeDeepLink } from "@/lib/notifications/events";

export function severityTone(severity: NotificationSeverity): "default" | "warning" | "critical" {
  if (severity === "critical") return "critical";
  if (severity === "warning") return "warning";
  return "default";
}

export function safeNotificationLink(dto: Pick<NotificationDTO, "deepLink">): string | null {
  return dto.deepLink && isSafeDeepLink(dto.deepLink) ? dto.deepLink : null;
}

export function payloadSummary(payload: NotificationPayloadDTO, locale: string, nowMs: number): string | null {
  const parts: string[] = [];
  if (payload.channel) parts.push(payload.channel.replace(/_/g, " "));
  if (payload.orderNumber) parts.push(payload.orderNumber);
  if (payload.quoteNumber) parts.push(payload.quoteNumber);
  if (payload.sku) parts.push(payload.sku);
  if (payload.amount && payload.currency) {
    parts.push(
      new Intl.NumberFormat(locale, { style: "currency", currency: payload.currency, maximumFractionDigits: 2 }).format(
        Number(payload.amount)
      )
    );
  }
  // Relative, so server and browser render the same text whatever their time zones.
  if (payload.slaDueAt) parts.push(formatRelative(payload.slaDueAt, nowMs, locale));
  return parts.length ? parts.join(" · ") : null;
}

export function eventTypeLabelKey(eventType: NotificationEventType): string {
  return `eventTypes.${eventType}`;
}
/** `alerts.*` message keys for channel names. */
export const CHANNEL_LABEL_KEY = {
  email: "channelEmail",
  slack: "channelSlack",
  telegram: "channelTelegram",
  web_push: "channelWebPush",
  whatsapp: "channelWhatsapp",
  sms: "channelSms",
} as const satisfies Record<NotificationChannel, string>;

const PROVIDERS: readonly NotificationProvider[] = ["smtp", "slack_webhook", "telegram_bot", "vapid", "whatsapp_cloud", "twilio", "msg91"];
export function isNotificationProvider(value: string): value is NotificationProvider {
  return (PROVIDERS as readonly string[]).includes(value);
}
