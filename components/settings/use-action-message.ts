"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import type { ActionFailure } from "@/lib/db/errors";

export const KNOWN_DETAILS = [
  "active_payments",
  "allocation_missing",
  "associated_item",
  "already_counted",
  "already_credited",
  "already_in_pick_list",
  "base_currency_changed",
  "batch_missing",
  "batch_not_here",
  "batch_not_in_order",
  "batch_quantity_mismatch",
  "buying_list_changed",
  "channel_invoiced",
  "claim_reference_required",
  "claim_transition",
  "credit_note_used",
  "duplicate_reference",
  "email_failed",
  "exceeds_received",
  "exchange_exceeds_return",
  "expired_stock_only",
  "expiry_not_tracked",
  "insufficient_cash",
  "insufficient_unexpired_stock",
  "invoice_required",
  "last_line",
  "listing_busy",
  "manual_check_required",
  "method_required",
  "mfg_date_mismatch",
  "no_buyer_email",
  "no_reserved_batches",
  "no_tracking_link",
  "not_a_service",
  "not_draft",
  "not_marketplace",
  "not_on_purchase_order",
  "not_overdue",
  "nothing_received",
  "nothing_to_refund",
  "order_closed",
  "order_invoiced",
  "order_not_pickable",
  "order_shipped",
  "over_scanned",
  "pack_incomplete",
  "pack_scan_required",
  "pick_list_closed",
  "reference_required",
  "refund_exceeds_due",
  "reminder_cooldown",
  "reminder_daily_cap",
  "reserved_batch_expired",
  "return_status",
  "rto_in_progress",
  "save_needs_item",
  "selling_item_required",
  "service_exists",
  "service_item",
  "service_required",
  "service_unchanged",
  "session_closed",
  "session_currency",
  "stock_moved",
  "stock_not_reserved",
  "store_archived",
  "tax_code_save",
  "tax_override",
  "tax_unchanged",
  "transport_not_configured",
  "uncounted_lines",
  "unknown_item",
  "unknown_tax_code",
  "variance_exceeds_available",
  "warehouse_mismatch",
  "wrong_batch",
  "empty",
  "not_pdf",
  "too_large",
  "encrypted",
  "corrupted",
  "too_many_pages",
  "page_too_large",
  "crop_out_of_bounds",
  "none_printable",
  "too_many",
] as const;
/** What stops a type change (OM023). Kept apart: a word like "stock" means something else in other refusals. */
const TYPE_LOCKS = ["open_orders", "open_returns", "open_quotations", "live_listings", "stock", "open_purchase_orders", "bundle_component", "component_untracked"] as const;
export const isTypeLock = (detail: string | null | undefined): detail is (typeof TYPE_LOCKS)[number] => (TYPE_LOCKS as readonly string[]).includes(detail ?? "");
export const isKnownDetail = (detail: string | null | undefined): detail is (typeof KNOWN_DETAILS)[number] =>
  (KNOWN_DETAILS as readonly string[]).includes(detail ?? "");

/** Maps a server ActionFailure to a localized, user-facing message. */
export function useActionMessage() {
  const t = useTranslations("errors");
  return useCallback(
    (failure: ActionFailure) =>
      // Refusals the user can act on have their own sentence; other details are appended to the general message.
      failure.error === "item_type_locked" && isTypeLock(failure.detail) ? t(`itemTypeLocked.${failure.detail}`) : isKnownDetail(failure.detail) ? t(`detail.${failure.detail}`) : t(failure.error, { detail: failure.detail ? ` (${failure.detail})` : "" }),
    [t]
  );
}
