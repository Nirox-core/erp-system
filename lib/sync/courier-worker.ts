import "server-only";

import { z } from "zod";

import { createCourierAdapter } from "@/adapters/courier";
import { isCourierProvider } from "@/adapters/courier/registry";
import {
  COURIER_PROFILES,
  COURIER_REGIONS,
  NDR_ACTIONS,
  type CourierAdapter,
  type CourierResult,
  type CourierShipment,
  type TrackingEvent,
} from "@/adapters/courier/types";
import { createLiveAdapter, createSandboxAdapter } from "@/adapters/marketplace";
import { connectorFor, MARKETPLACE_REGIONS } from "@/adapters/marketplace/registry";
import { CredentialCryptoError } from "@/lib/crypto/aead";
import { mapDbError } from "@/lib/db/errors";
import {
  claimCourierJobs,
  finishCourierJob,
  loadCourierJobContext,
  loadCourierJobCredentials,
  scheduleTrackingPolls,
  type ClaimedCourierJob,
} from "@/lib/db/sync-worker";
import type { TerminalJobFailure } from "@/lib/email/ops-alerts-core";
import { isLiveCourierEnabled, openCourierCredentials } from "@/lib/logistics/credentials";
import { CredentialKeyUnavailableError } from "@/lib/marketplace/credentials";
import { fromDbAddress } from "@/lib/orders/dto";
import { uploadShippingDocument } from "@/lib/supabase/storage";

import { sanitizeAdapterMessage } from "./sanitize";

/**
 * Courier half of the sync queue. Jobs are claimed one at a time: a booking is not safe to repeat
 * blindly, so it must never sit behind slow work until its lease runs out. The carrier call runs
 * outside any DB transaction; the outcome is applied by app.courier_job_finish in one transaction.
 */
const LEASE_SECONDS = 120;
const dec = z.string().regex(/^\d+(\.\d+)?$/);
const text = z.string().nullable();

const contextSchema = z.object({
  job_type: z.string(),
  shipment: z
    .object({
      id: z.guid(),
      status: z.string(),
      awb: text,
      carrier: text,
      service_code: text,
      service_name: text,
      label_format: z.enum(["thermal_4x6", "a4"]),
      payment_mode: z.enum(["prepaid", "cod", "credit"]),
      cod_amount: dec,
      currency: text,
      billable_weight_kg: dec.nullable(),
      pickup_at: text,
      eway_bill_number: text,
      order: z.object({ number: text, external_order_id: text }),
      ship_to: z.object({ name: text, phone: text, address: z.unknown().optional() }),
      ship_from: z.object({ name: z.string(), location: text, address: z.unknown().optional() }),
      boxes: z.array(
        z.object({
          number: z.number().int(),
          weight_kg: dec,
          length_cm: dec.nullable(),
          width_cm: dec.nullable(),
          height_cm: dec.nullable(),
          child_awb: text,
        })
      ),
      ndr: z
        .object({
          id: z.guid(),
          action: z.enum(NDR_ACTIONS).nullable(),
          payload: z.object({ phone: z.string().optional(), address_line: z.string().optional(), note: z.string().optional() }),
        })
        .nullable(),
    })
    .nullable(),
});
type ShipmentContext = NonNullable<z.infer<typeof contextSchema>["shipment"]>;

type Outcome = {
  ok: boolean;
  retryable?: boolean;
  error_code?: string;
  error_message?: string;
  http_status?: number;
  duration_ms?: number;
  result?: Record<string, unknown>;
  log_payload: Record<string, unknown>;
};

function failure(code: string, message: string, retryable: boolean, log: Record<string, unknown>): Outcome {
  return { ok: false, retryable, error_code: code, error_message: message, log_payload: log };
}

type AnyResult<T> = CourierResult<T> | { ok: false; error: { code: string; message: string; retryable: boolean; httpStatus?: number } };

function fromResult<T>(res: AnyResult<T>, log: Record<string, unknown>, result: (data: T) => Record<string, unknown>): Outcome {
  if (res.ok) return { ok: true, http_status: res.httpStatus, result: result(res.data), log_payload: log };
  return { ...failure(res.error.code, sanitizeAdapterMessage(res.error.message), res.error.retryable, log), http_status: res.error.httpStatus };
}

function toShipment(s: ShipmentContext): CourierShipment {
  return {
    id: s.id,
    awb: s.awb,
    carrier: s.carrier,
    serviceCode: s.service_code,
    serviceName: s.service_name,
    orderNumber: s.order.number ?? s.id.slice(0, 8),
    labelFormat: s.label_format,
    paymentMode: s.payment_mode,
    codAmount: s.cod_amount,
    currency: s.currency,
    billableWeightKg: s.billable_weight_kg,
    ewayBillNumber: s.eway_bill_number,
    from: { name: s.ship_from.name, phone: null, ...fromDbAddress(s.ship_from.address) },
    to: { name: s.ship_to.name ?? "Customer", phone: s.ship_to.phone, ...fromDbAddress(s.ship_to.address) },
    boxes: s.boxes.map((b) => ({
      number: b.number,
      weightKg: b.weight_kg,
      lengthCm: b.length_cm,
      widthCm: b.width_cm,
      heightCm: b.height_cm,
      childAwb: b.child_awb,
    })),
  };
}

/** Adapter event -> the shape app.shipment_apply_event reads. */
export function eventPayload(e: TrackingEvent): Record<string, unknown> {
  return {
    awb: e.awb,
    status: e.status,
    event_code: e.eventCode,
    event_at: e.eventAt,
    location: e.location,
    description: e.description,
    reason_code: e.reasonCode,
    attempt: e.attempt,
    dedupe_key: e.dedupeKey,
  };
}

async function buildAdapter(job: ClaimedCourierJob): Promise<CourierAdapter | Outcome> {
  const log = { provider: job.provider, profile: job.profile, mode: job.sandbox ? "sandbox" : "live" };
  const profile = z.enum(COURIER_PROFILES).safeParse(job.profile);
  const region = z.enum(COURIER_REGIONS).safeParse(job.region);
  if (!isCourierProvider(job.provider) || !profile.success || !region.success || !job.courier_connection_id) {
    return failure("context_invalid", "Courier account is not valid", false, log);
  }
  const target = { provider: job.provider, profile: profile.data, region: region.data, connectionId: job.courier_connection_id, sandbox: job.sandbox };
  const enabled = isLiveCourierEnabled();
  // Keys are only fetched when a live call is allowed at all.
  if (job.sandbox || !enabled) return createCourierAdapter(target, { enabled, auth: null });
  const sealed = await loadCourierJobCredentials(job.job_id, job.lease_token);
  if (!sealed) return createCourierAdapter(target, { enabled, auth: null });
  try {
    const auth = openCourierCredentials({ tenantId: job.tenant_id, connectionId: target.connectionId, provider: target.provider, profile: target.profile }, sealed);
    return createCourierAdapter(target, { enabled, auth });
  } catch (err) {
    if (err instanceof CredentialKeyUnavailableError) return failure("credentials_unavailable", "Key storage is not configured on this server", true, log);
    if (err instanceof CredentialCryptoError) {
      console.error(`[courier-worker] credential open failed for job ${job.job_id}: ${err.code}`);
      return failure("credentials_invalid", "Stored keys could not be read; re-enter them", false, log);
    }
    throw err;
  }
}

/** Deterministic path, so a retried fetch replaces its own file. */
async function storeLabel(job: ClaimedCourierJob, s: ShipmentContext, pdf: Uint8Array): Promise<string> {
  const path = `${job.tenant_id}/labels/${s.id}/${s.label_format}.pdf`;
  await uploadShippingDocument(job.tenant_id, path, pdf);
  return path;
}

/** Marketplace-managed shipping: the channel's AWB + label. Never creates a courier booking. */
async function runMarketplaceLabel(job: ClaimedCourierJob, s: ShipmentContext): Promise<Outcome> {
  const log: Record<string, unknown> = { channel: job.provider, mode: job.sandbox ? "sandbox" : "live" };
  const region = MARKETPLACE_REGIONS.find((r) => r === job.region);
  const connectorId = connectorFor(job.provider, job.region);
  if (!connectorId || !region || !job.channel_connection_id) return failure("not_supported", "This channel has no shipping labels", false, log);
  if (!s.order.external_order_id) return failure("context_invalid", "Order has no marketplace reference", false, log);
  const target = { connectorId, region, connectionId: job.channel_connection_id };
  if (!job.sandbox && process.env.MARKETPLACE_LIVE_ENABLED !== "true") {
    return failure("live_not_enabled", "Live marketplace calls are not enabled on this deployment", false, log);
  }
  // Live labels answer not_supported until that transport is wired; no keys are needed for that.
  const adapter = job.sandbox ? createSandboxAdapter(target) : createLiveAdapter(target, {});
  const res = await adapter.fetchShippingLabel({ externalOrderId: s.order.external_order_id, format: s.label_format });
  if (!res.ok) return fromResult(res, log, () => ({}));
  const path = await storeLabel(job, s, res.data.pdf);
  // Packing labels (order_labels + 4x6 crop) go through attachOrderLabelBytes in lib/logistics/order-labels.ts.
  // This worker still stores the shipment PDF at {tenant}/labels/{shipmentId}/; a later sync pass
  // can call attachOrderLabelBytes with source "marketplace" once the job context includes order_id,
  // then cleanupSupersededLabelObjects after that write commits.
  return { ok: true, http_status: res.httpStatus, result: { awb: res.data.awb, carrier: res.data.carrier, label_path: path }, log_payload: log };
}

async function runJob(job: ClaimedCourierJob): Promise<Outcome> {
  const parsed = contextSchema.safeParse(await loadCourierJobContext(job.job_id, job.lease_token));
  if (!parsed.success) {
    console.error(`[courier-worker] job ${job.job_id} context did not validate`, parsed.error.issues.map((i) => i.path.join(".")));
    return failure("context_invalid", "Job data is incomplete", false, {});
  }
  const s = parsed.data.shipment;
  if (job.job_type === "label_fetch" && job.channel_connection_id) {
    return s ? runMarketplaceLabel(job, s) : failure("context_invalid", "Shipment no longer exists", false, {});
  }
  const adapter = await buildAdapter(job);
  if (!("providerId" in adapter)) return adapter;
  const log: Record<string, unknown> = { provider: adapter.providerId, profile: adapter.profile, mode: adapter.mode };
  if (job.job_type === "courier_test") return fromResult(await adapter.testConnection(), log, () => ({}));
  if (!s) return failure("context_invalid", "Shipment no longer exists", false, log);
  const shipment = toShipment(s);
  if (shipment.awb) log.awb = shipment.awb;

  switch (job.job_type) {
    case "shipment_create":
      return fromResult(await adapter.createShipment(shipment), log, (b) => {
        log.awb = b.awb;
        return { awb: b.awb, child_awbs: b.childAwbs, carrier: b.carrier, courier_reference: b.courierReference, estimated_delivery_at: b.estimatedDeliveryAt };
      });
    case "label_fetch": {
      const res = await adapter.generateLabel(shipment);
      if (!res.ok) return fromResult(res, log, () => ({}));
      return { ok: true, http_status: res.httpStatus, result: { label_path: await storeLabel(job, s, res.data.pdf) }, log_payload: log };
    }
    case "shipment_cancel":
      return fromResult(await adapter.cancelShipment(shipment), log, () => ({}));
    case "pickup_schedule":
      if (!s.pickup_at) return failure("context_invalid", "Pickup time is missing", false, log);
      return fromResult(await adapter.schedulePickup({ shipment, pickupAt: s.pickup_at }), log, (p) => ({ pickup_reference: p.reference, pickup_at: p.pickupAt }));
    case "tracking_poll":
      if (!shipment.awb) return failure("context_invalid", "Shipment has no AWB", false, log);
      return fromResult(await adapter.getTracking({ awb: shipment.awb }), log, (events) => {
        log.events = events.length;
        return { events: events.map(eventPayload) };
      });
    case "ndr_submit": {
      if (!s.ndr?.action) return failure("context_invalid", "Delivery case has no action", false, log);
      const { payload, action } = s.ndr;
      log.action = action;
      return fromResult(
        await adapter.submitNdrAction({
          shipment,
          action,
          contact: { phone: payload.phone, addressLine: payload.address_line, note: payload.note },
          idempotencyKey: job.job_id,
        }),
        log,
        (d) => ({ events: d.events.map(eventPayload) })
      );
    }
    default:
      return failure("unknown_job_type", "Unknown job type", false, log);
  }
}

/** Tracking poll interval (seconds); COURIER_TRACKING_POLL_SECONDS overrides, 300..86400. */
function trackingPollInterval(): number {
  const v = Number(process.env.COURIER_TRACKING_POLL_SECONDS ?? "7200");
  return Number.isInteger(v) && v >= 300 && v <= 86_400 ? v : 7200;
}

export type CourierRunSummary = { claimed: number; succeeded: number; failed: number; retried: number; leaseLost: number; pollsQueued?: number };

export async function runCourierWorker(opts: {
  limit?: number;
  tenantId: string | null;
  sandboxOnly: boolean;
  onTerminalFailure?: (failure: TerminalJobFailure) => void;
}): Promise<CourierRunSummary> {
  const summary: CourierRunSummary = { claimed: 0, succeeded: 0, failed: 0, retried: 0, leaseLost: 0 };
  if (!opts.tenantId) summary.pollsQueued = await scheduleTrackingPolls(100, trackingPollInterval());
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  while (summary.claimed < limit) {
    const [job] = await claimCourierJobs({ limit: 1, leaseSeconds: LEASE_SECONDS, tenantId: opts.tenantId, sandboxOnly: opts.sandboxOnly });
    if (!job) break;
    summary.claimed += 1;
    const started = Date.now();
    let outcome: Outcome;
    try {
      outcome = await runJob(job);
    } catch (err) {
      // Storage or DB outage, or a bug: retry later. The raw message may hold buyer data, so it is not logged.
      console.error(`[courier-worker] job ${job.job_id} (${job.job_type}) crashed`, err instanceof Error ? err.name : typeof err);
      outcome = failure("worker_error", "Unexpected worker error", true, {});
    }
    outcome.duration_ms = Date.now() - started;
    try {
      const status = await finishCourierJob(job.job_id, job.lease_token, outcome);
      if (status === "succeeded") summary.succeeded += 1;
      else if (status === "queued") summary.retried += 1;
      else {
        summary.failed += 1;
        if (!job.sandbox) opts.onTerminalFailure?.({ queue: "courier", jobType: job.job_type, errorCode: outcome.error_code ?? status, jobId: job.job_id });
      }
    } catch (err) {
      if (mapDbError(err) !== "lease_lost") {
        // One job that cannot be finished must not stop the batch; its lease expires and it is retried.
        console.error(`[courier-worker] job ${job.job_id} could not be finished`, err instanceof Error ? err.name : typeof err);
        summary.failed += 1;
        continue;
      }
      console.warn(`[courier-worker] lease lost for job ${job.job_id}; outcome discarded`);
      summary.leaseLost += 1;
    }
  }
  return summary;
}
