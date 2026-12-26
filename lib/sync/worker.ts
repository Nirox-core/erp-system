import "server-only";

import { z } from "zod";

import { createLiveAdapter, createSandboxAdapter } from "@/adapters/marketplace";
import { connectorFor } from "@/adapters/marketplace/registry";
import type {
  AdapterResult,
  ChannelDocument,
  ChannelOrder,
  SandboxOrder,
  ConnectorId,
  ListingInput,
  MarketplaceAdapter,
  MarketplaceRegion,
  ValidationIssue,
} from "@/adapters/marketplace/types";
import { CredentialCryptoError } from "@/lib/crypto/aead";
import { looksLikePdf } from "@/lib/documents/pdf";
import { CredentialKeyUnavailableError, openConnectionCredentials } from "@/lib/marketplace/credentials";
import { computePushQuantity, type StockSnapshot } from "@/lib/marketplace/stock-math";
import { mapDbError } from "@/lib/db/errors";
import {
  claimSyncJobs,
  finishSyncJob,
  loadSyncJobContext,
  loadSyncJobCredentials,
  loadTrackingRef,
  scheduleOrderPolls,
  type ClaimedJob,
} from "@/lib/db/sync-worker";

import { configuredAppOrigin, trackingUrl } from "@/lib/logistics/routing";
import type { TerminalJobFailure } from "@/lib/email/ops-alerts-core";
import { uploadMarketplaceDocument } from "@/lib/supabase/storage";

import { runCourierWorker } from "./courier-worker";
import { requireLive, storableIssues } from "./listing-outcome";
import { sanitizeAdapterMessage } from "./sanitize";

/**
 * DB-backed outbox worker. Claims due jobs with a lease (FOR UPDATE SKIP LOCKED), runs the
 * adapter call outside any DB transaction, then records the outcome (status, backoff, listing
 * state, sanitized sync_logs row) through app.sync_job_finish. Safe to run concurrently.
 */
const dec = z.string().regex(/^-?\d+(\.\d+)?$/);
const nullableDec = dec.nullable();

const productSchema = z.object({
  id: z.guid(),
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
  job: z.object({ id: z.guid(), tenant_id: z.guid(), job_type: z.string() }),
  connection: z.object({
    id: z.guid(),
    channel: z.string(),
    region: z.string(),
    sandbox: z.boolean(),
    status: z.string(),
    external_account_ref: z.string().nullable(),
    has_credentials: z.boolean(),
    orders_cursor: z.string().max(500).nullable().optional(),
    orders_synced_at: z.string().nullable().optional(),
  }),
  order: z
    .object({
      id: z.guid(),
      external_order_id: z.string().nullable(),
      status: z.string(),
      external_status: z.string().nullable(),
      carrier: z.string().nullable(),
      tracking_number: z.string().nullable(),
      shipped_at: z.string().nullable(),
      items: z.array(z.object({ external_line_id: z.string().nullable(), external_sku: z.string().nullable(), quantity: dec })),
    })
    .nullable()
    .optional(),
  sandbox_skus: z
    .array(z.object({ external_sku: z.string(), price: dec }))
    .max(10)
    .nullable()
    .optional(),
  /** Document jobs on sandbox connections only (app.sandbox_order_tax). */
  sandbox_tax: z
    .object({
      external_order_id: z.string(),
      currency: z.string(),
      ship_region: z.string().nullable(),
      seller_state: z.string().nullable(),
      lines: z.array(
        z.object({
          external_line_id: z.string().nullable(),
          external_sku: z.string().nullable(),
          name: z.string(),
          hsn_sac: z.string().nullable(),
          uom: z.string(),
          quantity: dec,
          unit_price: dec,
          tax_rate: dec,
          line_total: dec,
        })
      ),
    })
    .nullable()
    .optional(),
  listing: z
    .object({
      id: z.guid(),
      status: z.string(),
      title: z.string().nullable(),
      selling_price: nullableDec,
      mrp: nullableDec,
      currency: z.string().nullable(),
      attributes: z.record(z.string(), z.unknown()),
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
        buildable: dec.optional(),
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
  /** Publish / update: app.sync_job_finish makes the listing live only for `live`. */
  listing_status?: "live" | "inactive" | "rejected" | "pending";
  validation_errors?: ValidationIssue[];
  pushed_qty?: number;
  http_status?: number;
  duration_ms?: number;
  /** Order jobs: ingested by app.order_apply_sync_result in the finish transaction. */
  orders?: Record<string, unknown>[];
  documents?: Record<string, unknown>[];
  next_cursor?: string | null;
  external_status?: string;
  log_payload: Record<string, unknown>;
};

const ORDER_JOB_TYPES = new Set(["order_fetch", "fulfillment_update", "invoice_fetch", "credit_note_fetch"]);
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const ORDER_LOOKBACK_MS = 7 * 86_400_000;

/** Adapter order -> the snake_case shape app.order_ingest_one validates (no PII beyond name / city). */
function orderPayload(o: ChannelOrder): Record<string, unknown> {
  const a = o.shippingAddress;
  return {
    external_order_id: o.externalOrderId,
    status: o.status,
    external_status: o.externalStatus,
    placed_at: o.placedAt,
    sla_due_at: o.slaDueAt,
    currency: o.currency,
    payment_type: o.paymentType,
    customer: { name: o.customerName },
    shipping_address: a
      ? { city: a.city ?? null, region: a.region ?? null, postal_code: a.postalCode ?? null, country_code: a.countryCode ?? null }
      : null,
    lines: o.lines.map((l) => ({
      external_line_id: l.externalLineId,
      external_sku: l.externalSku,
      name: l.name,
      quantity: l.quantity,
      unit_price: l.unitPrice,
      tax_rate: l.taxRate,
      tax_amount: l.taxAmount,
      line_total: l.lineTotal,
    })),
    totals: {
      shipping_total: o.totals.shippingTotal ?? null,
      discount_total: o.totals.discountTotal ?? null,
      grand_total: o.totals.grandTotal ?? null,
    },
  };
}

/** Adapter tax lines -> the shape app.marketplace_tax_lines validates; nothing when the channel sent only a header. */
function documentTaxPayload(d: ChannelDocument): Record<string, unknown> {
  if (!d.tax || !d.lines?.length) return {};
  return {
    tax: {
      regime: d.tax.regime,
      supply_type: d.tax.supplyType,
      place_of_supply: d.tax.placeOfSupply,
      seller_gstin: d.tax.sellerGstin,
      seller_state: d.tax.sellerState,
      buyer_gstin: d.tax.buyerGstin,
      buyer_name: d.tax.buyerName,
    },
    lines: d.lines.map((l) => ({
      external_line_id: l.externalLineId,
      external_sku: l.externalSku,
      description: l.description,
      hsn_sac: l.hsnSac,
      uom: l.uom,
      quantity: l.quantity,
      unit_price: l.unitPrice,
      discount: l.discount,
      taxable_value: l.taxableValue,
      tax_rate: l.taxRate,
      tax_category: l.taxCategory,
      cgst_amount: l.cgstAmount,
      sgst_amount: l.sgstAmount,
      igst_amount: l.igstAmount,
      line_total: l.lineTotal,
    })),
  };
}

function sandboxOrder(ctx: JobContext): SandboxOrder | null {
  const o = ctx.sandbox_tax;
  if (!o) return null;
  return {
    externalOrderId: o.external_order_id,
    currency: o.currency,
    shipRegion: o.ship_region,
    sellerState: o.seller_state,
    lines: o.lines.map((l) => ({
      externalLineId: l.external_line_id,
      externalSku: l.external_sku,
      name: l.name,
      hsnSac: l.hsn_sac,
      uom: l.uom,
      quantity: l.quantity,
      unitPrice: l.unit_price,
      taxRate: l.tax_rate,
      lineTotal: l.line_total,
    })),
  };
}

function storageName(externalId: string): string {
  return externalId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "document";
}

/**
 * Store each document PDF in the private marketplace-invoices bucket (deterministic path, so a
 * re-fetch overwrites), then hand metadata + path to the database. Non-PDF bytes are dropped.
 */
async function documentPayloads(job: ClaimedJob, docs: ChannelDocument[]): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const d of docs.slice(0, 100)) {
    let storagePath: string | null = null;
    if (d.pdf && d.pdf.length <= MAX_DOCUMENT_BYTES && looksLikePdf(d.pdf)) {
      storagePath = `${job.tenant_id}/${job.channel_connection_id}/${d.documentType}/${storageName(d.externalId)}.pdf`;
      await uploadMarketplaceDocument(job.tenant_id, storagePath, d.pdf);
    } else if (d.pdf) {
      console.warn(`[sync-worker] job ${job.job_id}: dropped a non-PDF or oversized document`);
    }
    out.push({
      kind: d.documentType,
      external_id: d.externalId,
      external_order_id: d.externalOrderId,
      number: d.number,
      issued_at: d.issuedAt,
      currency: d.currency,
      subtotal: d.subtotal,
      tax_total: d.taxTotal,
      grand_total: d.grandTotal,
      invoice_external_id: d.invoiceExternalId ?? null,
      reason: d.reason ?? null,
      storage_path: storagePath,
      ...documentTaxPayload(d),
    });
  }
  return out;
}

export type WorkerRunSummary = {
  claimed: number;
  succeeded: number;
  failed: number;
  retried: number;
  leaseLost: number;
  pollsQueued?: number;
  trackingPollsQueued?: number;
};

/** Order polling fallback interval (seconds); MARKETPLACE_ORDER_POLL_SECONDS overrides, 60..86400. */
function orderPollInterval(): number {
  const v = Number(process.env.MARKETPLACE_ORDER_POLL_SECONDS ?? "900");
  return Number.isInteger(v) && v >= 60 && v <= 86_400 ? v : 900;
}

const LEASE_SECONDS = 120;
/** app.sync_claim_jobs never hands out more than this per lease. */
const CLAIM_SIZE = 5;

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
    ...(stock.buildable !== undefined ? { buildable: stock.buildable } : {}),
  };
}

/** Sellable units for this channel: unexpired stock of its locations (combos: shared components), minus buffer, capped. */
function pushQuantity(listing: NonNullable<JobContext["listing"]>, stock: NonNullable<JobContext["stock"]>): number | null {
  return computePushQuantity(stockSnapshot(stock), listing.buffer_stock, listing.max_listing_qty);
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
    validation_errors: result.error.issues && storableIssues(result.error.issues),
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

async function runOrderJob(
  job: ClaimedJob,
  ctx: JobContext,
  adapter: MarketplaceAdapter,
  log: Record<string, unknown>
): Promise<Outcome> {
  const order = ctx.order ?? null;
  switch (job.job_type) {
    case "order_fetch": {
      const since = ctx.connection.orders_synced_at ?? new Date(Date.now() - ORDER_LOOKBACK_MS).toISOString();
      const result = await adapter.fetchOrders({
        since,
        cursor: ctx.connection.orders_cursor ?? null,
        sandboxSkus: job.sandbox ? (ctx.sandbox_skus ?? []).map((h) => ({ externalSku: h.external_sku, price: h.price })) : undefined,
      });
      return fromResult(result, log, (d) => {
        log.orders = d.orders.length;
        return { orders: d.orders.map(orderPayload), next_cursor: d.nextCursor };
      });
    }
    case "fulfillment_update": {
      if (!order?.external_order_id) return failure("context_invalid", "Order no longer exists", false, log);
      if (!order.tracking_number) return failure("validation_failed", "Tracking number is required", false, log);
      log.order = order.external_order_id;
      const ref = await loadTrackingRef(job.job_id, job.lease_token);
      const result = await adapter.updateFulfillment({
        externalOrderId: order.external_order_id,
        carrier: order.carrier ?? "Self",
        trackingNumber: order.tracking_number,
        trackingUrl: ref ? trackingUrl(configuredAppOrigin(process.env.NEXT_PUBLIC_APP_URL, process.env.APP_PUBLIC_URL), ref.tenantSlug, ref.awb) : null,
        shippedAt: order.shipped_at ?? new Date().toISOString(),
      });
      return fromResult(result, log, () => ({}));
    }
    case "invoice_fetch":
    case "credit_note_fetch": {
      if (job.job_type === "invoice_fetch" && !order?.external_order_id) {
        return failure("context_invalid", "Order no longer exists", false, log);
      }
      const ids = order?.external_order_id ? [order.external_order_id] : [];
      const input = { externalOrderIds: ids, sandboxOrder: job.sandbox ? sandboxOrder(ctx) : null };
      const result = job.job_type === "invoice_fetch" ? await adapter.fetchInvoices(input) : await adapter.fetchCreditNotes(input);
      if (!result.ok) return fromResult(result, log, () => ({}));
      let documents: Record<string, unknown>[];
      try {
        documents = await documentPayloads(job, result.data);
      } catch (err) {
        console.error(`[sync-worker] job ${job.job_id} document upload failed`, err instanceof Error ? err.name : typeof err);
        return failure("storage_unavailable", "Document storage is unavailable", true, log);
      }
      log.documents = documents.length;
      return { ok: true, http_status: result.httpStatus, documents, log_payload: log };
    }
    default:
      return failure("unknown_job_type", "Unknown job type", false, log);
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
  if (ORDER_JOB_TYPES.has(job.job_type)) return runOrderJob(job, ctx, adapter, log);
  if (!ctx.listing) return failure("context_invalid", "Listing no longer exists", false, log);
  const input = listingInput(ctx);
  log.sku = input.externalSku;
  const ref = { externalSku: input.externalSku, externalListingId: input.externalListingId, attributes: input.attributes };

  switch (job.job_type) {
    case "listing_publish":
      if (ctx.listing.product.deleted) return failure("product_deleted", "Product was deleted", false, log);
      if (!ctx.stock) return failure("context_invalid", "Stock snapshot missing", false, log);
      // The first stock count goes out with the listing; null (nothing to count) is left to the adapter, never sent as 0.
      input.quantity = pushQuantity(ctx.listing, ctx.stock);
      log.quantity = input.quantity;
      return fromResult(requireLive(await adapter.createListing(input)), log, (d) => ({ external_listing_id: d.externalListingId, listing_status: d.status }));
    case "listing_update":
      if (ctx.listing.product.deleted) return failure("product_deleted", "Product was deleted", false, log);
      // Content only: `input.quantity` stays unset, so an edit cannot change marketplace stock.
      return fromResult(requireLive(await adapter.updateListing(input)), log, (d) => ({ external_listing_id: d.externalListingId, listing_status: d.status }));
    case "listing_deactivate":
      return fromResult(await adapter.deactivateListing(ref), log, () => ({}));
    case "inventory_push": {
      if (ctx.listing.status !== "live") return { ok: true, skipped: true, log_payload: { ...log, reason: "listing_not_live" } };
      if (!ctx.stock) return failure("context_invalid", "Stock snapshot missing", false, log);
      const qty = pushQuantity(ctx.listing, ctx.stock);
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
 * passes the session tenant); the cron route passes neither. `onTerminalFailure` hears about every
 * non-sandbox job that will not be tried again.
 */
export async function runSyncWorker(
  opts: { limit?: number; tenantId?: string | null; sandboxOnly?: boolean; onTerminalFailure?: (failure: TerminalJobFailure) => void } = {}
): Promise<WorkerRunSummary> {
  const summary: WorkerRunSummary = { claimed: 0, succeeded: 0, failed: 0, retried: 0, leaseLost: 0 };
  // Cron runs (no tenant scope) also queue the order polling fallback before claiming.
  if (!opts.tenantId) summary.pollsQueued = await scheduleOrderPolls(50, orderPollInterval());
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  // Small claims, one after another: every job in a batch runs under the lease that started with the claim.
  while (summary.claimed < limit) {
    const jobs = await claimSyncJobs({
      limit: Math.min(CLAIM_SIZE, limit - summary.claimed),
      leaseSeconds: LEASE_SECONDS,
      tenantId: opts.tenantId ?? null,
      sandboxOnly: opts.sandboxOnly ?? false,
    });
    if (jobs.length === 0) break;
    summary.claimed += jobs.length;
    await runClaimedJobs(jobs, summary, opts.onTerminalFailure);
  }
  const courier = await runCourierWorker({ limit: opts.limit, tenantId: opts.tenantId ?? null, sandboxOnly: opts.sandboxOnly ?? false, onTerminalFailure: opts.onTerminalFailure });
  summary.claimed += courier.claimed;
  summary.succeeded += courier.succeeded;
  summary.failed += courier.failed;
  summary.retried += courier.retried;
  summary.leaseLost += courier.leaseLost;
  if (courier.pollsQueued !== undefined) summary.trackingPollsQueued = courier.pollsQueued;
  return summary;
}

async function runClaimedJobs(jobs: ClaimedJob[], summary: WorkerRunSummary, onTerminalFailure?: (failure: TerminalJobFailure) => void): Promise<void> {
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
      else {
        summary.failed += 1;
        if (!job.sandbox) onTerminalFailure?.({ queue: "marketplace", jobType: job.job_type, errorCode: outcome.error_code ?? status, jobId: job.job_id });
      }
    } catch (err) {
      if (mapDbError(err) === "lease_lost") {
        // Disconnected or lease expired while the call ran: the result is discarded on purpose.
        console.warn(`[sync-worker] lease lost for job ${job.job_id}; outcome discarded`);
        summary.leaseLost += 1;
        continue;
      }
      // One result that cannot be stored must not take the rest of the batch down with it. The lease expires and the
      // job is retried (or recorded as dead) by a later claim.
      console.error(`[sync-worker] could not store the result of job ${job.job_id} (${job.job_type})`, err);
      summary.failed += 1;
    }
  }
}
