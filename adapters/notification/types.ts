/**
 * Phase 7 NotificationAdapter contract.
 *
 * Built-in channels (no per-message cost): in-app SSE toast + chime (served by
 * /api/notifications/stream, no adapter), web_push, email, slack, telegram.
 * Metered channels (count against plans.whatsapp_credits_monthly via usage_counters
 * 'metered_messages', reserved by app.notify_claim_jobs under the per-tenant advisory lock):
 * whatsapp, sms.
 *
 * Adapters are stateless and never see the database: the worker hands them one leased job with the
 * already-decrypted secrets, and they return an outcome that app.notify_job_finish records.
 */
import type { NotificationChannel, NotificationEventType, NotificationSeverity } from "../../lib/notifications/events.ts";
import type { NotificationProvider } from "../../lib/notifications/providers.ts";

/** What external channels may carry: no amounts, costs, margins or buyer PII. */
export type OutboundMessage = {
  notificationId: string;
  eventType: NotificationEventType;
  severity: NotificationSeverity;
  title: string;
  body: string | null;
  /** Absolute https URL into the app (deep link), or null when no public origin is configured. */
  url: string | null;
  batchCount: number | null;
};

export type DispatchInput = {
  channel: NotificationChannel;
  provider: NotificationProvider;
  sandbox: boolean;
  message: OutboundMessage;
  recipient: { userId: string | null; email: string | null; phone: string | null };
  /** Non-secret routing values (chat id, phone number id, sender id ...). */
  target: Readonly<Record<string, unknown>>;
  /** Decrypted channel secrets (live only; null in sandbox). */
  secrets: Readonly<Record<string, string>> | null;
  /** Decrypted Web Push subscription (web_push only). */
  push: { endpoint: string; p256dh: string; auth: string } | null;
  signal: AbortSignal;
};

export type DispatchErrorCode =
  | "notification_live_not_enabled"
  | "credentials_missing"
  | "credentials_rejected"
  | "webhook_gone"
  | "subscription_gone"
  | "recipient_unreachable"
  | "url_rejected"
  | "rate_limited"
  | "provider_unavailable"
  | "provider_rejected"
  | "network_error"
  | "timeout"
  | "not_supported";

export type DispatchOutcome =
  | { ok: true; sandbox: boolean; response: Record<string, string | number | boolean> }
  | { ok: false; retryable: boolean; errorCode: DispatchErrorCode; response?: Record<string, string | number | boolean> };

export interface NotificationAdapter {
  readonly channel: NotificationChannel;
  readonly metered: boolean;
  send(input: DispatchInput): Promise<DispatchOutcome>;
}
