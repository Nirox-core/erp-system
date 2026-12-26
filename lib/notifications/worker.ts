import "server-only";

import { z } from "zod";

import { resolveNotificationAdapter, type DispatchOutcome } from "@/adapters/notification";
import { buildOutboundMessage } from "@/adapters/notification/format";
import { CredentialCryptoError } from "@/lib/crypto/aead";
import { mapDbError } from "@/lib/db/errors";
import {
  claimNotificationJobs,
  finishNotificationJob,
  loadNotificationJobCredentials,
  loadNotificationPushSubscription,
  scanDigestDue,
  scanDueNotifications,
  scanExpiryDue,
  scanRiskDue,
  type ClaimedNotificationJob,
} from "@/lib/db/sync-worker";
import type { TerminalJobFailure } from "@/lib/email/ops-alerts-core";
import { runPaymentReminders } from "@/lib/invoices/reminders";
import { configuredAppOrigin } from "@/lib/logistics/routing";
import { CredentialKeyUnavailableError } from "@/lib/marketplace/credentials";
import { isLiveNotificationsEnabled, openChannelSecrets, openPushSubscription } from "@/lib/notifications/credentials";
import { isNotificationChannel } from "@/lib/notifications/events";
import { isProviderFor } from "@/lib/notifications/providers";
import { checkPushEndpoint } from "@/lib/notifications/ssrf";

/**
 * Notification outbox worker (sync_worker login, no tenant context). Per job:
 * claim (quota reserved in SQL) -> open secrets for live configs only -> adapter.send with a hard
 * timeout -> app.notify_job_finish. Secrets, recipients' phone / email and provider bodies are
 * never logged; failures are recorded as short error codes in notification_delivery_logs.
 */
const SEND_TIMEOUT_MS = 10_000;

const recipientSchema = z
  .object({ user_id: z.guid().optional(), email: z.string().email().max(320).nullish(), phone: z.string().regex(/^\+[1-9]\d{6,14}$/).nullish() })
  .passthrough();

type FinishOutcome = { ok: boolean; sandbox?: boolean; retryable?: boolean; error_code?: string; response?: Record<string, unknown>; duration_ms?: number };

export type NotificationRunSummary = {
  dueRaised: number;
  claimed: number;
  sent: number;
  failed: number;
  retried: number;
  leaseLost: number;
  /** Payment reminder e-mails handled in this run (sent, or recorded while live e-mail is off). */
  reminders: number;
};

function fromDispatch(outcome: DispatchOutcome): FinishOutcome {
  return outcome.ok
    ? { ok: true, sandbox: outcome.sandbox, response: outcome.response }
    : { ok: false, retryable: outcome.retryable, error_code: outcome.errorCode, response: outcome.response ?? {} };
}

async function dispatch(job: ClaimedNotificationJob, origin: string | undefined): Promise<FinishOutcome> {
  if (!isNotificationChannel(job.channel) || !isProviderFor(job.channel, job.provider)) {
    return { ok: false, retryable: false, error_code: "config_invalid" };
  }
  const message = buildOutboundMessage(job.message, origin);
  if (!message) return { ok: false, retryable: false, error_code: "message_invalid" };
  const recipient = recipientSchema.safeParse(job.recipient ?? {});
  if (!recipient.success) return { ok: false, retryable: false, error_code: "recipient_unreachable" };
  const target = job.target && typeof job.target === "object" && !Array.isArray(job.target) ? (job.target as Record<string, unknown>) : {};

  const liveEnabled = isLiveNotificationsEnabled();
  let secrets: Record<string, string> | null = null;
  let push: { endpoint: string; p256dh: string; auth: string } | null = null;
  try {
    if (!job.sandbox && liveEnabled) {
      const sealed = await loadNotificationJobCredentials(job.outbox_id, job.lease_token);
      if (!sealed) return { ok: false, retryable: false, error_code: "credentials_missing" };
      secrets = openChannelSecrets({ tenantId: job.tenant_id, configId: job.config_id, channel: job.channel, provider: job.provider }, sealed);
    }
    if (job.channel === "web_push" && recipient.data.user_id) {
      const sealedSub = await loadNotificationPushSubscription(job.outbox_id, job.lease_token);
      const subId = (job.recipient as { push_subscription_id?: unknown }).push_subscription_id;
      if (!sealedSub || typeof subId !== "string") return { ok: false, retryable: false, error_code: "subscription_gone" };
      push = openPushSubscription({ tenantId: job.tenant_id, subscriptionId: subId, userId: recipient.data.user_id }, sealedSub);
      // Re-checked at send time: a stored endpoint can never be pointed at a private host.
      if (!checkPushEndpoint(push.endpoint).ok) return { ok: false, retryable: false, error_code: "url_rejected" };
    }
  } catch (err) {
    if (err instanceof CredentialKeyUnavailableError) return { ok: false, retryable: true, error_code: "credentials_unavailable" };
    if (err instanceof CredentialCryptoError) {
      console.error(`[notify-worker] secret open failed for job ${job.outbox_id}: ${err.code}`);
      return { ok: false, retryable: false, error_code: "credentials_invalid" };
    }
    throw err;
  }

  const adapter = resolveNotificationAdapter(job.channel, { sandbox: job.sandbox, liveEnabled });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    return fromDispatch(await adapter.send({
      channel: job.channel,
      provider: job.provider,
      sandbox: job.sandbox,
      message,
      recipient: { userId: recipient.data.user_id ?? null, email: recipient.data.email ?? null, phone: recipient.data.phone ?? null },
      target,
      secrets,
      push,
      signal: controller.signal,
    }));
  } finally {
    clearTimeout(timer);
    secrets = null;
  }
}

export async function runNotificationWorker(opts: {
  limit?: number;
  tenantId: string | null;
  sandboxOnly: boolean;
  scanDue?: boolean;
  /** Hears about every non-sandbox message that will not be tried again. */
  onTerminalFailure?: (failure: TerminalJobFailure) => void;
}): Promise<NotificationRunSummary> {
  const summary: NotificationRunSummary = { dueRaised: 0, claimed: 0, sent: 0, failed: 0, retried: 0, leaseLost: 0, reminders: 0 };
  if (opts.scanDue && !opts.tenantId) {
    summary.dueRaised = await scanDueNotifications(200);
    try {
      const risk = await scanRiskDue(20);
      summary.dueRaised += risk.raised;
      if (risk.failed > 0) console.error(`[notify-worker] risk scan failed for ${risk.failed} workspace(s); see Postgres warnings`);
    } catch (err) {
      // A failed risk scan must not hold back message delivery; it is due again on the next run.
      console.error("[notify-worker] risk scan failed", err instanceof Error ? err.message : typeof err);
    }
    try {
      // Also re-checks low stock and queues marketplace pushes for SKUs that lost sellable units overnight.
      const expiry = await scanExpiryDue(20);
      summary.dueRaised += expiry.raised;
      if (expiry.failed > 0) console.error(`[notify-worker] expiry scan failed for ${expiry.failed} workspace(s); see Postgres warnings`);
    } catch (err) {
      console.error("[notify-worker] expiry scan failed", err instanceof Error ? err.message : typeof err);
    }
    try {
      const digests = await scanDigestDue(20);
      if (digests.failed > 0) console.error(`[notify-worker] digest failed for ${digests.failed} workspace(s); see Postgres warnings`);
    } catch (err) {
      console.error("[notify-worker] digest scan failed", err instanceof Error ? err.message : typeof err);
    }
  }
  const origin = configuredAppOrigin(process.env.NEXT_PUBLIC_APP_URL, process.env.APP_PUBLIC_URL);
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 25);
  const jobs = await claimNotificationJobs({ limit, leaseSeconds: 300, tenantId: opts.tenantId, sandboxOnly: opts.sandboxOnly });
  summary.claimed = jobs.length;

  for (const job of jobs) {
    const started = Date.now();
    let outcome: FinishOutcome;
    try {
      outcome = await dispatch(job, origin);
    } catch (err) {
      // DB outage or a bug: retry later. Error text may hold recipient data, so only the name is logged.
      console.error(`[notify-worker] job ${job.outbox_id} (${job.channel}) crashed`, err instanceof Error ? err.name : typeof err);
      outcome = { ok: false, retryable: true, error_code: "worker_error" };
    }
    outcome.duration_ms = Date.now() - started;
    try {
      const status = await finishNotificationJob(job.outbox_id, job.lease_token, outcome);
      if (status === "sent" || status === "sent_sandbox") summary.sent += 1;
      else if (status === "queued") summary.retried += 1;
      else {
        summary.failed += 1;
        if (!job.sandbox) opts.onTerminalFailure?.({ queue: "notifications", jobType: job.channel, errorCode: outcome.error_code ?? status, jobId: job.outbox_id });
      }
    } catch (err) {
      if (mapDbError(err) !== "lease_lost") {
        // One job that cannot be finished must not stop the batch; its lease expires and it is retried.
        console.error(`[notify-worker] job ${job.outbox_id} could not be finished`, err instanceof Error ? err.name : typeof err);
        summary.failed += 1;
        continue;
      }
      console.warn(`[notify-worker] lease lost for job ${job.outbox_id}; outcome discarded`);
      summary.leaseLost += 1;
    }
  }
  if (opts.scanDue && !opts.tenantId) {
    try {
      // After the alerts, so a slow e-mail provider never holds those back. Five per run, every five minutes.
      const reminders = await runPaymentReminders(5);
      summary.reminders = reminders.sent + reminders.stubbed;
      if (reminders.failed > 0) console.error(`[notify-worker] ${reminders.failed} payment reminder(s) could not be sent`);
    } catch (err) {
      console.error("[notify-worker] payment reminders failed", err instanceof Error ? err.message : typeof err);
    }
  }
  return summary;
}
