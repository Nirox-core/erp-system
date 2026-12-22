/**
 * Adapter resolution. Fail-closed live mode: a live (non-sandbox) channel only reaches a provider
 * when NOTIFICATIONS_LIVE_ENABLED is exactly "true"; otherwise every send returns
 * `notification_live_not_enabled` (non-retryable) and the delivery log shows why.
 * Sandbox configs always use the simulator, whatever the switch says.
 */
import { METERED_CHANNELS, type NotificationChannel } from "../../lib/notifications/events.ts";
import { createLiveAdapter } from "./live.ts";
import { SANDBOX_NOTIFICATION_ADAPTERS } from "./sandbox.ts";
import type { NotificationAdapter } from "./types.ts";

export type { DispatchInput, DispatchOutcome, NotificationAdapter, OutboundMessage } from "./types.ts";

function closedAdapter(channel: NotificationChannel): NotificationAdapter {
  return {
    channel,
    metered: METERED_CHANNELS.includes(channel),
    async send() {
      return { ok: false, retryable: false, errorCode: "notification_live_not_enabled" };
    },
  };
}

export function resolveNotificationAdapter(
  channel: NotificationChannel,
  opts: { sandbox: boolean; liveEnabled: boolean; fetchImpl?: typeof fetch }
): NotificationAdapter {
  if (opts.sandbox) return SANDBOX_NOTIFICATION_ADAPTERS[channel];
  if (!opts.liveEnabled) return closedAdapter(channel);
  return createLiveAdapter(channel, opts.fetchImpl);
}
