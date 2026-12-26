import "server-only";

import { toActionFailure } from "@/lib/auth/guards";
import { StaleRecordError } from "@/lib/catalog/action-helpers";
import type { ActionFailure } from "@/lib/db/errors";
import { SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { CredentialKeyUnavailableError } from "@/lib/marketplace/credentials";

/** Codes whose DETAIL is always set by our own RAISE (a field or state name, never row data). */
const OUR_DETAIL_CODES = new Set<ActionFailure["error"]>([
  "insufficient_stock", "document_state", "return_exceeds", "courier_inactive", "shipment_state", "shipping_route", "ndr_state", "rto_state",
  "insufficient_unexpired_stock", "batch_required", "batch_invalid", "invalid_transition", "pack_mismatch", "pick_list_state",
]);

/** Unique / check constraint name -> form field. */
const CONSTRAINT_FIELD: Record<string, string> = {
  courier_connections_profile_key: "profile",
  courier_connections_provider_check: "region",
  shipments_eway_check: "ewayBillNumber",
  shipments_text_check: "vehicleNumber",
};

function constraintName(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth += 1) {
    const { constraint_name: name, cause } = current as { constraint_name?: unknown; cause?: unknown };
    if (typeof name === "string") return name;
    current = cause;
  }
  return null;
}

/**
 * Expected failures -> typed ActionFailure. Anything unexpected is logged with context and rethrown
 * to the error boundary. Postgres DETAIL (which can echo a whole row) is never forwarded.
 */
export function logisticsFailure(err: unknown, context: string): ActionFailure {
  if (err instanceof StaleRecordError) return { ok: false, error: "stale" };
  if (err instanceof CredentialKeyUnavailableError) return { ok: false, error: "encryption_unavailable" };
  if (err instanceof SyncWorkerNotConfiguredError) {
    console.error(`[action:${context}] sync worker database role not configured`);
    return { ok: false, error: "worker_unavailable" };
  }
  const failure = toActionFailure(err, context);
  const constraint = constraintName(err);
  if (failure.error === "duplicate") {
    if (constraint === "shipments_one_active_per_order_key") return { ok: false, error: "shipment_exists" };
    const field = CONSTRAINT_FIELD[constraint ?? ""];
    return { ok: false, error: "duplicate", fieldErrors: field ? { [field]: ["duplicate"] } : undefined };
  }
  if (failure.error === "not_found" && constraint) {
    // A foreign key still points at the row being removed.
    return { ok: false, error: "courier_inactive", detail: "in_use" };
  }
  if (failure.error === "invalid_input") {
    const field = CONSTRAINT_FIELD[constraint ?? ""] ?? (!constraint && /^[a-z_]{1,40}$/.test(failure.detail ?? "") ? failure.detail : null);
    return { ok: false, error: "invalid_input", fieldErrors: field ? { [field]: ["invalid"] } : undefined };
  }
  return OUR_DETAIL_CODES.has(failure.error) ? failure : { ok: false, error: failure.error };
}
