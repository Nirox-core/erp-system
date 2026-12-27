import "server-only";

import { toActionFailure } from "@/lib/auth/guards";
import { StaleRecordError } from "@/lib/catalog/action-helpers";
import type { ActionFailure } from "@/lib/db/errors";
import { SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";

import { CredentialKeyUnavailableError } from "./credentials";

/** Unique-index name -> form field (duplicates show next to the right input). */
const UNIQUE_FIELD: Record<string, string> = {
  channel_connections_tenant_id_channel_region_sandbox_key: "connectorId",
  sku_mappings_tenant_id_channel_connection_id_external_sku_key: "externalSku",
  sku_mappings_one_per_product: "productId",
  channel_listings_one_per_mapping: "externalSku",
  sync_jobs_idempotency_key: "idempotencyKey",
  manual_stores_tenant_name_live_key: "name",
};

/** DETAIL values our own RAISEs use (safe to show; Postgres FK / CHECK DETAIL never is). */
const OUR_DETAILS = new Set([
  "associated_item",
  "service_item",
  "channel_connection_id",
  "product_id",
  "sku_mapping_id",
  "listing_id",
  "job_id",
  "stock_warehouse_ids",
  "connection_inactive",
  "not_syncable",
  "listing_busy",
  "listing_state",
  "listing_active",
  "idempotency_key",
  "job_type",
  "store_archived",
]);

function constraintName(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (typeof current === "object" && current !== null && "constraint_name" in current) {
      const name = (current as { constraint_name?: unknown }).constraint_name;
      if (typeof name === "string") return name;
    }
    current = typeof current === "object" && current !== null && "cause" in current ? (current as { cause?: unknown }).cause : null;
  }
  return null;
}

/**
 * Expected failures -> typed ActionFailure; anything unexpected is logged with context and
 * rethrown to the error boundary. Credential values never reach an error path: the only data
 * here are SQLSTATEs, constraint names, and our own DETAIL codes.
 */
export function marketplaceFailure(err: unknown, context: string): ActionFailure {
  if (err instanceof StaleRecordError) return { ok: false, error: "stale" };
  if (err instanceof CredentialKeyUnavailableError) return { ok: false, error: "encryption_unavailable" };
  if (err instanceof SyncWorkerNotConfiguredError) {
    console.error(`[action:${context}] sync worker database role not configured`);
    return { ok: false, error: "worker_unavailable" };
  }
  const failure = toActionFailure(err, context);
  if (failure.error === "duplicate") {
    const constraint = constraintName(err);
    if (constraint === "sync_jobs_listing_inflight_key") return { ok: false, error: "listing_conflict", detail: "listing_busy" };
    const field = UNIQUE_FIELD[constraint ?? ""];
    return { ok: false, error: "duplicate", fieldErrors: field ? { [field]: ["duplicate"] } : undefined };
  }
  if (failure.error === "quota_exceeded") return failure;
  const detail = failure.detail && OUR_DETAILS.has(failure.detail) ? failure.detail : null;
  if (failure.error === "invalid_input" && detail) {
    return { ok: false, error: "invalid_input", fieldErrors: { [detail]: ["invalid"] } };
  }
  return { ok: false, error: failure.error, detail };
}
