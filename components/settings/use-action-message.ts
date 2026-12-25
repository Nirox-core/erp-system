"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import type { ActionFailure } from "@/lib/db/errors";

const KNOWN_DETAILS = [
  "active_payments",
  "base_currency_changed",
  "insufficient_cash",
  "listing_busy",
  "no_tracking_link",
  "nothing_to_refund",
  "order_invoiced",
  "order_shipped",
  "session_closed",
  "session_currency",
  "store_archived",
  "tax_override",
  "tax_unchanged",
  "unknown_tax_code",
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
