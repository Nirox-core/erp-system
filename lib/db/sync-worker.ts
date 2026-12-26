import "server-only";

import postgres from "postgres";

import { rpcDto } from "./json";

/**
 * Connection for the sync queue worker (`SYNC_WORKER_DATABASE_URL` -> `sync_worker`).
 * The role has no table privileges: it can only call app.sync_claim_jobs / sync_job_context /
 * sync_job_credentials / sync_job_finish. Fails closed if it connects as anything else.
 */
let client: ReturnType<typeof postgres> | null = null;
let roleCheck: Promise<void> | null = null;

export class SyncWorkerNotConfiguredError extends Error {
  constructor() {
    super("SYNC_WORKER_DATABASE_URL is not configured");
    this.name = "SyncWorkerNotConfiguredError";
  }
}

function getClient(): ReturnType<typeof postgres> {
  if (!client) {
    const url = process.env.SYNC_WORKER_DATABASE_URL;
    if (!url) throw new SyncWorkerNotConfiguredError();
    client = postgres(url, { max: 2, idle_timeout: 20, prepare: false });
  }
  return client;
}

async function assertRole(c: ReturnType<typeof postgres>): Promise<void> {
  if (!roleCheck) {
    roleCheck = (async () => {
      const rows = await c<{ role: string; rolsuper: boolean; rolbypassrls: boolean }[]>`
        select current_user as role, r.rolsuper, r.rolbypassrls
        from pg_catalog.pg_roles r where r.rolname = current_user`;
      const row = rows[0];
      if (!row || row.role !== "sync_worker" || row.rolsuper || row.rolbypassrls) {
        throw new Error(`SYNC_WORKER_DATABASE_URL connects as "${row?.role ?? "unknown"}", expected sync_worker.`);
      }
    })().catch((err: unknown) => {
      roleCheck = null;
      throw err;
    });
  }
  return roleCheck;
}

export type ClaimedJob = {
  job_id: string;
  lease_token: string;
  tenant_id: string;
  channel_connection_id: string;
  channel: string;
  region: string;
  sandbox: boolean;
  job_type: string;
  listing_id: string | null;
  attempts: number;
  max_attempts: number;
};

export async function claimSyncJobs(opts: {
  limit: number;
  leaseSeconds: number;
  tenantId: string | null;
  sandboxOnly: boolean;
}): Promise<ClaimedJob[]> {
  const c = getClient();
  await assertRole(c);
  return c<ClaimedJob[]>`
    select * from app.sync_claim_jobs(${opts.limit}, ${opts.leaseSeconds}, ${opts.tenantId}::uuid, ${opts.sandboxOnly})`;
}

export async function loadSyncJobContext(jobId: string, lease: string): Promise<unknown> {
  const c = getClient();
  const rows = await c<{ ctx: unknown }[]>`select app.sync_job_context(${jobId}::uuid, ${lease}::uuid) as ctx`;
  return rows[0]?.ctx ?? null;
}

/** Controlled read of the sealed blob for a job this worker currently leases (never logged). */
export async function loadSyncJobCredentials(jobId: string, lease: string): Promise<{ ciphertext: Buffer; keyVersion: number } | null> {
  const c = getClient();
  const rows = await c<{ ciphertext: Buffer; key_version: number }[]>`
    select ciphertext, key_version from app.sync_job_credentials(${jobId}::uuid, ${lease}::uuid)`;
  const row = rows[0];
  return row ? { ciphertext: row.ciphertext, keyVersion: row.key_version } : null;
}

export async function finishSyncJob(jobId: string, lease: string, outcome: Record<string, unknown>): Promise<string> {
  const c = getClient();
  const rows = await c<{ status: string }[]>`
    select app.sync_job_finish(${jobId}::uuid, ${lease}::uuid, ${JSON.stringify(outcome)}::text::jsonb) as status`;
  return rows[0]?.status ?? "unknown";
}

/** Cron only: enqueue order_fetch for connections not polled within `intervalSeconds` (returns jobs queued). */
export async function scheduleOrderPolls(limit: number, intervalSeconds: number): Promise<number> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ n: number }[]>`select app.sync_schedule_order_polls(${limit}::int, ${intervalSeconds}::int) as n`;
  return rows[0]?.n ?? 0;
}

/** Branded tracking link parts for a leased fulfillment_update job; null when no ERP shipment exists. */
export async function loadTrackingRef(jobId: string, lease: string): Promise<{ tenantSlug: string; awb: string } | null> {
  const c = getClient();
  const rows = await c<{ ref: { tenant_slug: string; awb: string } | null }[]>`
    select app.sync_job_tracking_ref(${jobId}::uuid, ${lease}::uuid) as ref`;
  const ref = rows[0]?.ref;
  return ref ? { tenantSlug: ref.tenant_slug, awb: ref.awb } : null;
}

// ---------------------------------------------------------------------------
// Phase 6: courier jobs and tracking webhooks (same restricted login)
// ---------------------------------------------------------------------------
export type ClaimedCourierJob = {
  job_id: string;
  lease_token: string;
  tenant_id: string;
  job_type: string;
  courier_connection_id: string | null;
  channel_connection_id: string | null;
  provider: string;
  profile: string | null;
  region: string;
  sandbox: boolean;
  shipment_id: string | null;
  attempts: number;
  max_attempts: number;
};

export async function claimCourierJobs(opts: {
  limit: number;
  leaseSeconds: number;
  tenantId: string | null;
  sandboxOnly: boolean;
}): Promise<ClaimedCourierJob[]> {
  const c = getClient();
  await assertRole(c);
  return c<ClaimedCourierJob[]>`
    select * from app.courier_claim_jobs(${opts.limit}, ${opts.leaseSeconds}, ${opts.tenantId}::uuid, ${opts.sandboxOnly})`;
}

export async function loadCourierJobContext(jobId: string, lease: string): Promise<unknown> {
  const c = getClient();
  const rows = await c<{ ctx: unknown }[]>`select app.courier_job_context(${jobId}::uuid, ${lease}::uuid) as ctx`;
  return rows[0]?.ctx ?? null;
}

/** Sealed courier keys for a job this worker currently leases (never logged). */
export async function loadCourierJobCredentials(jobId: string, lease: string): Promise<{ ciphertext: Buffer; keyVersion: number } | null> {
  const c = getClient();
  const rows = await c<{ ciphertext: Buffer; key_version: number }[]>`
    select ciphertext, key_version from app.courier_job_credentials(${jobId}::uuid, ${lease}::uuid)`;
  const row = rows[0];
  return row ? { ciphertext: row.ciphertext, keyVersion: row.key_version } : null;
}

export async function finishCourierJob(jobId: string, lease: string, outcome: Record<string, unknown>): Promise<string> {
  const c = getClient();
  const rows = await c<{ status: string }[]>`
    select app.courier_job_finish(${jobId}::uuid, ${lease}::uuid, ${JSON.stringify(outcome)}::text::jsonb) as status`;
  return rows[0]?.status ?? "unknown";
}

/** Cron only: queue tracking polls for live shipments not updated within `intervalSeconds`. */
export async function scheduleTrackingPolls(limit: number, intervalSeconds: number): Promise<number> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ n: number }[]>`select app.courier_schedule_polls(${limit}::int, ${intervalSeconds}::int) as n`;
  return rows[0]?.n ?? 0;
}

export type CourierWebhookTarget = {
  tenant_id: string;
  provider: string;
  profile: string;
  region: string;
  sandbox: boolean;
  ciphertext: Buffer | null;
  key_version: number | null;
};

/** Verification key of one active connection (webhook secret only, never the carrier API keys). */
export async function loadCourierWebhookTarget(connectionId: string): Promise<CourierWebhookTarget | null> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<CourierWebhookTarget[]>`select * from app.courier_webhook_secret(${connectionId}::uuid)`;
  return rows[0] ?? null;
}

export type CourierWebhookCounts = { applied: number; recorded: number; duplicate: number; unmatched: number };

// ---------------------------------------------------------------------------
// Phase 7: notification outbox + marketplace order notifications (same restricted login)
// ---------------------------------------------------------------------------
export type ClaimedNotificationJob = {
  outbox_id: string;
  lease_token: string;
  tenant_id: string;
  channel: string;
  provider: string;
  sandbox: boolean;
  config_id: string;
  attempts: number;
  max_attempts: number;
  message: unknown;
  recipient: unknown;
  target: unknown;
};

export async function claimNotificationJobs(opts: {
  limit: number;
  leaseSeconds: number;
  tenantId: string | null;
  sandboxOnly: boolean;
}): Promise<ClaimedNotificationJob[]> {
  const c = getClient();
  await assertRole(c);
  return c<ClaimedNotificationJob[]>`
    select * from app.notify_claim_jobs(${opts.limit}::int, ${opts.leaseSeconds}::int, ${opts.tenantId}::uuid, ${opts.sandboxOnly})`;
}

/** Sealed channel secrets for a live job this worker currently leases (never logged). */
export async function loadNotificationJobCredentials(outboxId: string, lease: string): Promise<{ ciphertext: Buffer; keyVersion: number } | null> {
  const c = getClient();
  const rows = await c<{ ciphertext: Buffer; key_version: number }[]>`
    select ciphertext, key_version from app.notify_job_credentials(${outboxId}::uuid, ${lease}::uuid)`;
  const row = rows[0];
  return row ? { ciphertext: row.ciphertext, keyVersion: row.key_version } : null;
}

export async function loadNotificationPushSubscription(outboxId: string, lease: string): Promise<{ ciphertext: Buffer; keyVersion: number } | null> {
  const c = getClient();
  const rows = await c<{ ciphertext: Buffer; key_version: number }[]>`
    select ciphertext, key_version from app.notify_job_push_subscription(${outboxId}::uuid, ${lease}::uuid)`;
  const row = rows[0];
  return row ? { ciphertext: row.ciphertext, keyVersion: row.key_version } : null;
}

export async function finishNotificationJob(outboxId: string, lease: string, outcome: Record<string, unknown>): Promise<string> {
  const c = getClient();
  const rows = await c<{ status: string }[]>`
    select app.notify_job_finish(${outboxId}::uuid, ${lease}::uuid, ${JSON.stringify(outcome)}::text::jsonb) as status`;
  return rows[0]?.status ?? "unknown";
}

/** Cron only: SLA warnings + CRM follow-ups due (returns alerts raised). */
export async function scanDueNotifications(limit: number): Promise<number> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ r: { sla_warnings?: number; followups?: number } | null }[]>`select app.notify_scan_due(${limit}::int) as r`;
  const r = rows[0]?.r;
  return (r?.sla_warnings ?? 0) + (r?.followups ?? 0);
}

export type RiskScanCounts = { scanned: number; raised: number; failed: number };

/** Cron only: daily risk checks for workspaces not scanned in the last 20 hours (deduplicated digests). */
export async function scanRiskDue(limit: number): Promise<RiskScanCounts> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ r: RiskScanCounts | null }[]>`select app.risk_scan_due(${limit}::int) as r`;
  return rows[0]?.r ?? { scanned: 0, raised: 0, failed: 0 };
}

/** Cron only: once per workspace day, batches that ran out or are about to. Each batch is announced once per event. */
export async function scanExpiryDue(limit: number): Promise<RiskScanCounts> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ r: RiskScanCounts | null }[]>`select app.expiry_scan_due(${limit}::int) as r`;
  return rows[0]?.r ?? { scanned: 0, raised: 0, failed: 0 };
}

export type ClaimedPaymentReminder = {
  reminderId: string;
  tenantId: string;
  invoiceId: string;
  invoiceNumber: string;
  dueDate: string;
  daysOverdue: number;
  balanceDue: string;
  currency: string;
  buyerName: string | null;
  buyerEmail: string | null;
  buyerPhone: string | null;
  buyerCountry: string | null;
  sellerName: string;
  sandbox: boolean;
  supportEmail: string | null;
  upiId: string | null;
};

/** Cron only: reserves the scheduled payment reminders that are due, across the workspaces that turned them on. */
export async function claimPaymentReminders(limit: number): Promise<ClaimedPaymentReminder[]> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ r: unknown }[]>`select app.payment_reminders_claim(${limit}::int) as r`;
  return rpcDto<ClaimedPaymentReminder[]>(rows[0]?.r ?? [], "payment_reminders_claim");
}

/** Records how a reserved reminder went, with its action-log row. */
export async function finishPaymentReminder(
  reminderId: string,
  delivery: { status: "sent" | "stubbed" | "failed"; messageId: string | null; error: string | null }
): Promise<void> {
  const c = getClient();
  await assertRole(c);
  await c`select app.payment_reminder_job_finish(${reminderId}::uuid, ${delivery.status}, ${delivery.messageId}, ${delivery.error})`;
}

export type DigestDueCounts = { built: number; failed: number };

/** Cron only: today's anomaly digest for workspaces that have none yet. SQL only, no model call and no credits. */
export async function scanDigestDue(limit: number): Promise<DigestDueCounts> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ r: DigestDueCounts | null }[]>`select app.ai_digest_due(${limit}::int) as r`;
  return rows[0]?.r ?? { built: 0, failed: 0 };
}

export type MarketplaceWebhookTarget = {
  tenant_id: string;
  channel: string;
  region: string;
  sandbox: boolean;
  ciphertext: Buffer | null;
  key_version: number | null;
};

/** Webhook verification key of one active marketplace connection (never its API credentials). */
export async function loadMarketplaceWebhookTarget(connectionId: string): Promise<MarketplaceWebhookTarget | null> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<MarketplaceWebhookTarget[]>`select * from app.marketplace_webhook_secret(${connectionId}::uuid)`;
  return rows[0] ?? null;
}

/** Amazon SQS routing: the single live connection that owns a SellerId, or null. */
export async function marketplaceConnectionForSeller(channel: "amazon", sellerId: string): Promise<string | null> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ id: string | null }[]>`select app.marketplace_connection_for_seller(${channel}, ${sellerId}) as id`;
  return rows[0]?.id ?? null;
}

export type MarketplaceIngestCounts = { received: number; new: number; duplicate: number };

/** Call only after the signature / relay secret was verified. */
export async function ingestMarketplaceEvents(connectionId: string, events: Record<string, unknown>[]): Promise<MarketplaceIngestCounts> {
  const c = getClient();
  await assertRole(c);
  const rows = await c<{ counts: MarketplaceIngestCounts }[]>`
    select app.marketplace_event_ingest(${connectionId}::uuid, ${JSON.stringify(events)}::text::jsonb) as counts`;
  return rows[0]?.counts ?? { received: 0, new: 0, duplicate: 0 };
}

/** Call only after the signature was verified. */
export async function ingestCourierWebhook(connectionId: string, events: Record<string, unknown>[]): Promise<CourierWebhookCounts> {
  const c = getClient();
  const rows = await c<{ counts: CourierWebhookCounts }[]>`
    select app.courier_webhook_ingest(${connectionId}::uuid, ${JSON.stringify(events)}::text::jsonb) as counts`;
  return rows[0]?.counts ?? { applied: 0, recorded: 0, duplicate: 0, unmatched: 0 };
}
