"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import type { ActionFailure } from "@/lib/db/errors";

export const KNOWN_DETAILS = [
  "active_payments",
  "allocation_missing",
  "already_counted",
  "base_currency_changed",
  "batch_not_here",
  "batch_not_in_order",
  "batch_quantity_mismatch",
  "buying_list_changed",
  "expired_stock_only",
  "expiry_not_tracked",
  "insufficient_cash",
  "insufficient_unexpired_stock",
  "listing_busy",
  "mfg_date_mismatch",
  "no_reserved_batches",
  "no_tracking_link",
  "nothing_to_refund",
  "order_invoiced",
  "order_shipped",
  "reserved_batch_expired",
  "session_closed",
  "session_currency",
  "stock_moved",
  "store_archived",
  "tax_override",
  "tax_unchanged",
  "uncounted_lines",
  "unknown_tax_code",
  "variance_exceeds_available",
] as const;
const isKnownDetail = (detail: string | null | undefined): detail is (typeof KNOWN_DETAILS)[number] =>
  (KNOWN_DETAILS as readonly string[]).includes(detail ?? "");

/** Maps a server ActionFailure to a localized, user-facing message. */
export function useActionMessage() {
  const t = useTranslations("errors");
  return useCallback(
    (failure: ActionFailure) =>
      // Refusals the user can act on have their own sentence; other details are appended to the general message.
      isKnownDetail(failure.detail) ? t(`detail.${failure.detail}`) : t(failure.error, { detail: failure.detail ? ` (${failure.detail})` : "" }),
    [t]
  );
}
