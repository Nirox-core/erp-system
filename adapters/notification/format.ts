/**
 * Outbound message shaping (pure). The worker builds an OutboundMessage from the leased job's
 * `message` jsonb (which app.notify_claim_jobs already limits to title / body / event / severity /
 * link / batch count) and each channel renders plain text from it. Nothing here adds amounts.
 */
import { z } from "zod";

import { NOTIFICATION_EVENT_TYPES, NOTIFICATION_SEVERITIES, isSafeDeepLink } from "../../lib/notifications/events.ts";
import type { OutboundMessage } from "./types.ts";

const jobMessage = z.object({
  notification_id: z.string().uuid(),
  event_type: z.enum(NOTIFICATION_EVENT_TYPES),
  severity: z.enum(NOTIFICATION_SEVERITIES),
  title: z.string().min(1).max(200),
  body: z.string().max(500).nullable().optional(),
  deep_link: z.string().max(300).nullable().optional(),
  batch_count: z.number().int().positive().nullable().optional(),
});

/** Strips control characters so a title can never inject markup / extra lines into a provider payload. */
export function plainText(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

export function buildOutboundMessage(raw: unknown, origin: string | undefined): OutboundMessage | null {
  const parsed = jobMessage.safeParse(raw);
  if (!parsed.success) return null;
  const m = parsed.data;
  const url = origin && m.deep_link && isSafeDeepLink(m.deep_link) ? `${origin}${m.deep_link}` : null;
  return {
    notificationId: m.notification_id,
    eventType: m.event_type,
    severity: m.severity,
    title: plainText(m.title, 200),
    body: m.body ? plainText(m.body, 500) : null,
    url,
    batchCount: m.batch_count ?? null,
  };
}

const SEVERITY_PREFIX = { info: "", warning: "⚠️ ", critical: "🚨 " } as const;

/** One short plain-text rendering shared by Slack, Telegram, SMS and WhatsApp template params. */
export function renderText(message: OutboundMessage, max = 600): string {
  const lines = [`${SEVERITY_PREFIX[message.severity]}${message.title}`];
  if (message.body) lines.push(message.body);
  if (message.url) lines.push(message.url);
  return lines.join("\n").slice(0, max);
}

/** Slack mrkdwn: escape the three control characters Slack documents (&, <, >). */
export function slackEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function slackPayload(message: OutboundMessage): { text: string } {
  const title = slackEscape(`${SEVERITY_PREFIX[message.severity]}${message.title}`);
  const parts = [`*${title}*`];
  if (message.body) parts.push(slackEscape(message.body));
  if (message.url) parts.push(`<${message.url}|Open in OMS>`);
  return { text: parts.join("\n") };
}
