import "server-only";

import { z } from "zod";

import { createLiveAdapter, createSandboxAdapter } from "@/adapters/marketplace";
import { connectorFor } from "@/adapters/marketplace/registry";
import type {
  AdapterResult,
  ConnectorId,
  ListingInput,
  MarketplaceAdapter,
  MarketplaceRegion,
  ValidationIssue,
} from "@/adapters/marketplace/types";
import { CredentialCryptoError } from "@/lib/crypto/aead";
import { CredentialKeyUnavailableError, openConnectionCredentials } from "@/lib/marketplace/credentials";
import { computePushQuantity, type StockSnapshot } from "@/lib/marketplace/stock-math";
import { mapDbError } from "@/lib/db/errors";
import {
  claimSyncJobs,
  finishSyncJob,
  loadSyncJobContext,
  loadSyncJobCredentials,
  type ClaimedJob,
} from "@/lib/db/sync-worker";

import { sanitizeAdapterMessage } from "./sanitize";

/**
 * DB-backed outbox worker. Claims due jobs with a lease (FOR UPDATE SKIP LOCKED), runs the
 * adapter call outside any DB transaction, then records the outcome (status, backoff, listing
 * state, sanitized sync_logs row) through app.sync_job_finish. Safe to run concurrently.
 */
const dec = z.string().regex(/^-?\d+(\.\d+)?$/);
const nullableDec = dec.nullable();

const productSchema = z.object({
  id: z.string().uuid(),
  sku: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  brand: z.string().nullable(),
  category: z.string().nullable(),
  barcode: z.string().nullable(),
  barcode_type: z.string().nullable(),
  hsn_sac: z.string().nullable(),
  tax_code: z.string().nullable(),
  uom: z.string(),
  mrp: nullableDec,
  selling_price: nullableDec,
  weight_kg: nullableDec,
  length_cm: nullableDec,
  width_cm: nullableDec,
  height_cm: nullableDec,
  is_bundle: z.boolean(),
  track_inventory: z.boolean(),
  deleted: z.boolean(),
});

const contextSchema = z.object({
  job: z.object({ id: z.string().uuid(), tenant_id: z.string().uuid(), job_type: z.string() }),
  connection: z.object({
    id: z.string().uuid(),
    channel: z.string(),
    region: z.string(),
    sandbox: z.boolean(),
    status: z.string(),
    external_account_ref: z.string().nullable(),
    has_credentials: z.boolean(),
  }),
  listing: z
    .object({
      id: z.string().uuid(),
      status: z.string(),
      title: z.string().nullable(),
      selling_price: nullableDec,
      mrp: nullableDec,
      currency: z.string().nullable(),
      attributes: z.record(z.unknown()),
      external_listing_id: z.string().nullable(),
      external_sku: z.string(),
      buffer_stock: z.number().int().min(0),
      max_listing_qty: z.number().int().min(1).nullable(),
      product: productSchema,
    })
    .nullable(),
  stock: z
    .union([
      z.object({ kind: z.literal("simple"), available: dec }),
      z.object({ kind: z.literal("untracked"), available: dec }),
      z.object({
        kind: z.literal("bundle"),
        components: z.array(z.object({ per_bundle: dec, available: dec, tracked: z.boolean() })),
      }),
    ])
    .nullable(),
});

type JobContext = z.infer<typeof contextSchema>;

type Outcome = {
  ok: boolean;
  retryable?: boolean;
  skipped?: boolean;
  error_code?: string;
  error_message?: string;
  external_listing_id?: string;
  validation_errors?: ValidationIssue[];
  pushed_qty?: number;
  http_status?: number;
  duration_ms?: number;
  log_payload: Record<string, unknown>;
};

export type WorkerRunSummary = { claimed: number; succeeded: number; failed: number; retried: number; leaseLost: number };

const LEASE_SECONDS = 120;

export function isLiveMarketplaceEnabled(): boolean {
  return process.env.MARKETPLACE_LIVE_ENABLED === "true";
}

function listingInput(ctx: JobContext): ListingInput {
  const l = ctx.listing!;
  const p = l.product;
  return {
    externalSku: l.external_sku,
    externalListingId: l.external_listing_id,
    title: l.title ?? p.name,
    sellingPrice: l.selling_price ?? p.selling_price,
    mrp: l.mrp ?? p.mrp,
    currency: l.currency,
    attributes: l.attributes,
    product: {
      sku: p.sku,
      name: p.name,
      description: p.description,
      brand: p.brand,
      category: p.category,
      barcode: p.barcode,
      barcodeType: p.barcode_type,
      hsnSac: p.hsn_sac,
      taxCode: p.tax_code,
      uom: p.uom,
      mrp: p.mrp,
      sellingPrice: p.selling_price,
      weightKg: p.weight_kg,
      lengthCm: p.length_cm,
      widthCm: p.width_cm,
      heightCm: p.height_cm,
    },
  };
}

function stockSnapshot(stock: NonNullable<JobContext["stock"]>): StockSnapshot {
  if (stock.kind === "untracked") return { kind: "untracked" };
  if (stock.kind === "simple") return { kind: "simple", available: stock.available };
  return {
    kind: "bundle",
    components: stock.components.map((c) => ({ perBundle: c.per_bundle, available: c.available, tracked: c.tracked })),
  };
}

function failure(code: string, message: string, retryable: boolean, log: Record<string, unknown>): Outcome {
  return { ok: false, retryable, error_code: code, error_message: message, log_payload: log };
}

function fromResult<T>(result: AdapterResult<T>, log: Record<string, unknown>, onOk: (data: T) => Partial<Outcome>): Outcome {
  if (result.ok) return { ok: true, http_status: result.httpStatus, log_payload: log, ...onOk(result.data) };
  return {
    ok: false,
    retryable: result.error.retryable,
    error_code: result.error.code,
    error_message: sanitizeAdapterMessage(result.error.message),
    validation_errors: result.error.issues?.slice(0, 50).map((i) => ({
      code: i.code.slice(0, 60),
      field: i.field?.slice(0, 60) ?? null,
      message: sanitizeAdapterMessage(i.message),
    })),
    http_status: result.error.httpStatus,
    log_payload: log,
  };
}

async function buildAdapter(job: ClaimedJob, ctx: JobContext, connectorId: ConnectorId): Promise<MarketplaceAdapter | Outcome> {
  const target = { connectorId, region: job.region as MarketplaceRegion, connectionId: job.channel_connection_id };
  if (job.sandbox) return createSandboxAdapter(target);

  const log = { connector: connectorId, mode: "live" };
  if (!isLiveMarketplaceEnabled()) {
    return failure("live_not_enabled", "Live marketplace calls are not enabled on this deployment", false, log);
  }
  if (!ctx.connection.has_credentials) return failure("credentials_missing", "No keys stored for this channel", false, log);
  const sealed = await loadSyncJobCredentials(job.job_id, job.lease_token);
  if (!sealed) return failure("credentials_missing", "No keys stored for this channel", false, log);
  try {
    const auth = openConnectionCredentials({
      tenantId: job.tenant_id,
      connectionId: job.channel_connection_id,
      channel: job.channel,
      ciphertext: sealed.ciphertext,
      keyVersion: sealed.keyVersion,
    });
    return createLiveAdapter(target, auth);
  } catch (err) {
    if (err instanceof CredentialKeyUnavailableError) {
      return failure("credentials_unavailable", "Key storage is not configured on this server", true, log);
    }
    if (err instanceof CredentialCryptoError) {
      console.error(`[sync-worker] credential open failed for job ${job.job_id}: ${err.code}`);
      return failure("credentials_invalid", "Stored keys could not be read; re-enter them", false, log);
    }
    throw err;
  }
}

async function runJob(job: ClaimedJob): Promise<Outcome> {
  const parsed = contextSchema.safeParse(await loadSyncJobContext(job.job_id, job.lease_token));
  if (!parsed.success) {
    console.error(`[sync-worker] job ${job.job_id} context did not validate`, parsed.error.flatten().formErrors);
    return failure("context_invalid", "Job data is incomplete", false, {});
  }
  const ctx = parsed.data;
  const connectorId = connectorFor(job.channel, job.region);
  if (!connectorId) return failure("not_syncable", "This channel does not sync", false, { channel: job.channel });

  const adapter = await buildAdapter(job, ctx, connectorId);
  if (!("connectorId" in adapter)) return adapter;
  const log: Record<string, unknown> = { connector: connectorId, mode: adapter.mode };

  if (job.job_type === "connection_test") {
    return fromResult(await adapter.testConnection(), log, () => ({}));
  }
  if (!ctx.listing) return failure("context_invalid", "Listing no longer exists", false, log);
  const input = listingInput(ctx);
  log.sku = input.externalSku;
  const ref = { externalSku: input.externalSku, externalListingId: input.externalListingId, attributes: input.attributes };

  switch (job.job_type) {
    case "listing_publish":
      if (ctx.listing.product.deleted) return failure("product_deleted", "Product was deleted", false, log);
      return fromResult(await adapter.createListing(input), log, (d) => ({ external_listing_id: d.externalListingId }));
    case "listing_update":
      if (ctx.listing.product.deleted) return failure("product_deleted", "Product was deleted", false, log);
      return fromResult(await adapter.updateListing(input), log, (d) => ({ external_listing_id: d.externalListingId }));
    case "listing_deactivate":
      return fromResult(await adapter.deactivateListing(ref), log, () => ({}));
    case "inventory_push": {
      if (ctx.listing.status !== "live") return { ok: true, skipped: true, log_payload: { ...log, reason: "listing_not_live" } };
      if (!ctx.stock) return failure("context_invalid", "Stock snapshot missing", false, log);
      const qty = computePushQuantity(stockSnapshot(ctx.stock), ctx.listing.buffer_stock, ctx.listing.max_listing_qty);
      if (qty === null) return { ok: true, skipped: true, log_payload: { ...log, reason: "untracked" } };
      log.quantity = qty;
      return fromResult(await adapter.pushInventory({ ...ref, quantity: qty }), log, () => ({ pushed_qty: qty }));
    }
    default:
      return failure("unknown_job_type", "Unknown job type", false, log);
  }
}

/**
 * Process due jobs. `tenantId` / `sandboxOnly` scope a run (the "process sandbox now" action
 * passes the session tenant); the cron route passes neither.
 */
export async function runSyncWorker(opts: { limit?: number; tenantId?: string | null; sandboxOnly?: boolean } = {}): Promise<WorkerRunSummary> {
  const summary: WorkerRunSummary = { claimed: 0, succeeded: 0, failed: 0, retried: 0, leaseLost: 0 };
  const jobs = await claimSyncJobs({
    limit: Math.min(Math.max(opts.limit ?? 20, 1), 50),
    leaseSeconds: LEASE_SECONDS,
    tenantId: opts.tenantId ?? null,
    sandboxOnly: opts.sandboxOnly ?? false,
  });
  summary.claimed = jobs.length;

  for (const job of jobs) {
    const started = Date.now();
    let outcome: Outcome;
    try {
      outcome = await runJob(job);
    } catch (err) {
      // Unexpected bug or DB error: record a retryable failure; never forward the raw message.
      console.error(`[sync-worker] job ${job.job_id} (${job.job_type}) crashed`, err instanceof Error ? err.name : typeof err);
      outcome = failure("worker_error", "Unexpected worker error", true, {});
    }
    outcome.duration_ms = Date.now() - started;
    try {
      const status = await finishSyncJob(job.job_id, job.lease_token, outcome);
      if (status === "succeeded") summary.succeeded += 1;
      else if (status === "queued") summary.retried += 1;
      else summary.failed += 1;
    } catch (err) {
      if (mapDbError(err) === "lease_lost") {
        // Disconnected or lease expired while the call ran: the result is discarded on purpose.
        console.warn(`[sync-worker] lease lost for job ${job.job_id}; outcome discarded`);
        summary.leaseLost += 1;
        continue;
      }
      throw err;
    }
  }
  return summary;
}
