"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

/** Validation codes with their own sentence; anything else reads "Check this field." */
export const FIELD_CODES = [
  "bundle_cannot_track_expiry",
  "control_characters",
  "date_out_of_range",
  "duplicate_batch",
  "duplicate_line",
  "duplicate_product",
  "invalid_claim_reference",
  "invalid_date",
  "invalid_decimal",
  "invalid_reference",
  "invalid_reference_utr",
  "invalid_upi_id",
  "mfg_after_expiry",
  "must_be_positive",
  "needs_stock_tracking",
  "not_positive",
  "nothing_received_yet",
  "nothing_to_count",
  "receipts_are_available",
  "reference_pair",
  "required",
  "same_bucket",
  "same_warehouse",
  "too_long",
  "too_many",
  "too_many_lines",
] as const;
const isFieldCode = (code: string): code is (typeof FIELD_CODES)[number] => (FIELD_CODES as readonly string[]).includes(code);

/** Maps the codes of a Zod / RPC field error to sentences, each one once. */
export function useFieldMessages() {
  const t = useTranslations("errors.field");
  return useCallback(
    (codes: readonly string[] | undefined): string[] | undefined =>
      codes?.length ? [...new Set(codes.map((code) => (isFieldCode(code) ? t(code) : t("invalid"))))] : undefined,
    [t]
  );
}
