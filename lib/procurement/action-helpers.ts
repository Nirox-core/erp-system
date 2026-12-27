import "server-only";

import type { ZodError } from "zod";

import { toActionFailure } from "@/lib/auth/guards";
import { invalidInput } from "@/lib/catalog/action-helpers";
import type { ActionFailure } from "@/lib/db/errors";

const CONSTRAINT_FIELD: Record<string, string> = {
  suppliers_tenant_name_live_key: "name",
  marketplace_settlements_ref_key: "settlementRef",
};

/** These codes are only raised by our own RPCs with a fixed DETAIL (field, state or SKU), never row data. */
const OUR_DETAIL_CODES = new Set<ActionFailure["error"]>([
  "purchase_order_state", "over_receive", "supplier_in_use", "item_type_not_allowed", "reconciliation_state", "not_stockable", "payment_mismatch", "document_state",
  "ai_credits_exhausted", "ai_sql_rejected", "ai_live_not_enabled", "ai_provider_error", "ai_view_forbidden", "feature_disabled",
  "batch_required", "batch_invalid", "supplier_return_state", "insufficient_stock", "insufficient_unexpired_stock",
]);

function errorField(err: unknown, key: "constraint_name"): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && typeof current === "object" && current !== null; depth += 1) {
    const value = (current as Record<string, unknown>)[key];
    if (typeof value === "string") return value;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

const camel = (v: string) => v.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** Expected failures -> ActionFailure with a form field where one is known. Postgres' own DETAIL is dropped. */
export function phase8Failure(err: unknown, context: string): ActionFailure {
  const failure = toActionFailure(err, context);
  if (OUR_DETAIL_CODES.has(failure.error)) return failure;
  // The buying list moved on between loading and drafting; other stale answers carry nothing to show.
  if (failure.error === "stale") return { ok: false, error: "stale", detail: failure.detail === "buying_list_changed" ? failure.detail : null };
  const constraint = errorField(err, "constraint_name");
  const known = constraint ? CONSTRAINT_FIELD[constraint] : undefined;
  if (failure.error === "duplicate") return { ok: false, error: "duplicate", fieldErrors: known ? { [known]: ["duplicate"] } : undefined };
  // Our RAISE ... DETAIL is a snake_case field name (or row_N); a constraint violation's DETAIL is row data.
  const detail = !constraint && /^[a-z_]{1,40}[0-9]{0,4}$/.test(failure.detail ?? "") ? failure.detail ?? null : null;
  if (!detail) return { ok: false, error: failure.error };
  return { ok: false, error: failure.error, detail, fieldErrors: { [camel(detail)]: [failure.error === "not_found" ? "not_found" : "invalid"] } };
}

export const invalid = (error: ZodError): ActionFailure => invalidInput(error);
