import "server-only";

import { sql } from "drizzle-orm";
import type { ZodError } from "zod";

import { toActionFailure } from "@/lib/auth/guards";
import type { DbTx } from "@/lib/db";
import type { ActionFailure } from "@/lib/db/errors";
import { UnknownTaxCodeError } from "@/lib/tax/codes";
import type { MembershipRole } from "@/types";

export const CATALOG_WRITERS = ["tenant_admin", "operations_manager"] as const satisfies readonly MembershipRole[];

/**
 * Re-read the caller's membership under FOR SHARE (app.require_role_locked) so a concurrent
 * demotion / removal serialises with this write. Throws 42501 when the role is not allowed.
 */
export async function requireRoleLocked(tx: DbTx, roles: readonly MembershipRole[]): Promise<MembershipRole> {
  const list = sql.join(
    roles.map((r) => sql`${r}`),
    sql`, `
  );
  const rows = await tx.execute<{ role: MembershipRole }>(
    sql`select app.require_role_locked(array[${list}]::text[]) as role`
  );
  const role = rows[0]?.role;
  if (!role) throw Object.assign(new Error("Role check returned no row"), { code: "42501" });
  return role;
}

/** The record changed since the form loaded it (optimistic concurrency for stale tabs). */
export class StaleRecordError extends Error {
  constructor() {
    super("Record changed since it was loaded");
    this.name = "StaleRecordError";
  }
}

/**
 * Optimistic concurrency. Product update/delete schemas require `expected`; older optional
 * callers (marketplace connection / listing edits) still pass undefined and skip the check.
 */
export function assertFresh(current: Date | string, expected: string | undefined): void {
  if (expected === undefined) return;
  const a = new Date(current).getTime();
  const b = new Date(expected).getTime();
  if (Number.isNaN(a) || Number.isNaN(b) || a !== b) throw new StaleRecordError();
}

export function invalidInput(error: ZodError): ActionFailure {
  return { ok: false, error: "invalid_input", fieldErrors: error.flatten().fieldErrors as Record<string, string[]> };
}

/** DETAIL names a column; these forms call it something else. */
const FORM_FIELD: Record<string, string> = { bundle_items: "bundleItems", extra_costs: "extraCosts", item_kind: "itemKind", purchase_cost: "purchaseCost" };

/** Unique-index name -> form field, so duplicates show next to the right input. */
const UNIQUE_FIELD: Record<string, string> = {
  products_tenant_sku_live_key: "sku",
  products_tenant_barcode_live_key: "barcode",
  warehouses_tenant_id_code_key: "code",
  warehouse_bins_code_unique: "code",
  product_bundle_items_unique: "bundleItems",
  price_lists_tenant_id_name_key: "name",
  price_lists_one_default_key: "isDefault",
  saved_searches_name_key: "name",
  saved_searches_one_default_key: "isDefault",
  orders_tenant_store_ref_key: "storeOrderRef",
  orders_tenant_channel_external_key: "externalOrderId",
};

function constraintName(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (typeof current === "object" && current !== null && "constraint_name" in current) {
      const name = (current as { constraint_name?: unknown }).constraint_name;
      if (typeof name === "string") return name;
    }
    current = typeof current === "object" && current !== null && "cause" in current
      ? (current as { cause?: unknown }).cause
      : null;
  }
  return null;
}

/**
 * Expected failures -> typed ActionFailure (translated by `errors.<code>`); anything unexpected
 * is logged with context and rethrown to the error boundary (never swallowed).
 */
export function catalogFailure(err: unknown, context: string): ActionFailure {
  if (err instanceof StaleRecordError) return { ok: false, error: "stale" };
  if (err instanceof UnknownTaxCodeError) {
    return { ok: false, error: "invalid_input", fieldErrors: { taxCode: ["unknown_tax_code"] } };
  }
  const failure = toActionFailure(err, context);
  if (failure.error === "duplicate") {
    const field = UNIQUE_FIELD[constraintName(err) ?? ""];
    // Unique-violation DETAIL echoes key values; never forward it.
    return { ok: false, error: "duplicate", fieldErrors: field ? { [field]: ["duplicate"] } : undefined };
  }
  // Only DETAIL strings raised by our own RPCs/triggers are safe to show; Postgres CHECK / FK
  // violations put the whole failing row (cost price included) in DETAIL.
  if (failure.error === "invalid_input" && failure.detail && /^[a-z_]{1,40}$/.test(failure.detail)) {
    // Our 22023 RAISEs name the offending field in DETAIL (e.g. "reason", "quantity").
    return { ok: false, error: "invalid_input", fieldErrors: { [FORM_FIELD[failure.detail] ?? failure.detail]: ["invalid"] } };
  }
  if (failure.error === "conflict" && failure.detail === "base_currency_changed") return failure;
  if (!OUR_DETAIL_CODES.has(failure.error)) return { ok: false, error: failure.error };
  return failure;
}

// Codes whose DETAIL is always set by our own RAISE (a field / state name, never row data).
const OUR_DETAIL_CODES = new Set<ActionFailure["error"]>([
  "quota_exceeded",
  "insufficient_stock",
  "stock_count_state",
  "insufficient_unexpired_stock",
  "batch_required",
  "batch_invalid",
  "expiry_tracking_locked",
  "product_in_use",
  "item_type_locked",
  "item_type_not_allowed",
  "transfer_closed",
  "plan_too_small",
  "invalid_transition",
  "credit_limit",
  "document_state",
  "payment_mismatch",
  "fx_rate_missing",
  "price_override",
  "totals_mismatch",
  "pos_session",
  "return_exceeds",
  "channel_inactive",
  "quote_state",
  "quote_converted",
  "margin_approval",
  "quote_link",
  "feature_disabled",
  "pack_mismatch",
  "return_state",
  "claim_state",
  "reminder_cooldown",
  "reminder_unavailable",
]);
