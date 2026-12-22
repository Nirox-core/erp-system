/**
 * Sandbox Simulator for every notification channel: no network, deterministic message ids, and
 * the same validation a live send would apply (recipient present, text renderable). The worker
 * only routes sandbox configs here; app.notify_job_finish records `sent_sandbox`.
 */
import { createHash } from "node:crypto";

import { METERED_CHANNELS, NOTIFICATION_CHANNELS, type NotificationChannel } from "../../lib/notifications/events.ts";
import { renderText } from "./format.ts";
import type { DispatchInput, DispatchOutcome, NotificationAdapter } from "./types.ts";

function sandboxId(input: DispatchInput): string {
  return `sbx_${createHash("sha256")
    .update(`${input.channel}:${input.message.notificationId}:${input.recipient.userId ?? "workspace"}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export function createSandboxAdapter(channel: NotificationChannel): NotificationAdapter {
  return {
    channel,
    metered: METERED_CHANNELS.includes(channel),
    async send(input: DispatchInput): Promise<DispatchOutcome> {
      if (input.signal.aborted) return { ok: false, retryable: true, errorCode: "timeout" };
      if ((channel === "sms" || channel === "whatsapp") && !input.recipient.phone) {
        return { ok: false, retryable: false, errorCode: "recipient_unreachable" };
      }
      if (channel === "email" && !input.recipient.email) {
        return { ok: false, retryable: false, errorCode: "recipient_unreachable" };
      }
      const text = renderText(input.message);
      return { ok: true, sandbox: true, response: { message_id: sandboxId(input), chars: text.length, simulated: true } };
    },
  };
}

export const SANDBOX_NOTIFICATION_ADAPTERS: Readonly<Record<NotificationChannel, NotificationAdapter>> = Object.fromEntries(
  NOTIFICATION_CHANNELS.map((c) => [c, createSandboxAdapter(c)])
) as Record<NotificationChannel, NotificationAdapter>;
