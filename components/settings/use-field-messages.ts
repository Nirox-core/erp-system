"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

/** Validation codes with their own sentence (errors.field); anything else reads "Check this field." */
export const FIELD_CODES = [
  "base_currency_locked",
  "before_start",
  "bundle_cannot_be_variant",
  "bundle_cannot_track_expiry",
  "bundle_quantity",
  "cash_only",
  "channel_needs_order",
  "choose_option",
  "control_characters",
  "credit_amount",
  "credit_needs_account",
  "date_out_of_range",
  "default_active",
  "discount_exceeds",
  "duplicate",
  "duplicate_batch",
  "duplicate_component",
  "duplicate_line",
  "duplicate_product",
  "duplicate_tier",
  "eway_bill_required",
  "https_only",
  "invalid_attribute_key",
  "invalid_awb",
  "invalid_barcode",
  "invalid_check_digit",
  "invalid_claim_reference",
  "invalid_code",
  "invalid_color",
  "invalid_country",
  "invalid_currency",
  "invalid_date",
  "invalid_decimal",
  "invalid_distance",
  "invalid_doc_no",
  "invalid_email",
  "invalid_eway_bill",
  "invalid_fiscal_year",
  "invalid_hsn_sac",
  "invalid_listing_id",
  "invalid_lr",
  "invalid_percent",
  "invalid_phone",
  "invalid_prefix",
  "invalid_rate",
  "invalid_reference",
  "invalid_reference_utr",
  "invalid_region",
  "invalid_sku",
  "invalid_store",
  "invalid_tax_filter",
  "invalid_tax_id",
  "invalid_text",
  "invalid_tracking",
  "invalid_transporter",
  "invalid_uom",
  "invalid_upi_id",
  "invalid_url",
  "invalid_vehicle",
  "key_too_long",
  "limit_reached",
  "line_has_batch",
  "line_or_product",
  "link_required",
  "margin_range",
  "mfg_after_expiry",
  "mixed_grading",
  "mode_not_supported",
  "must_be_positive",
  "needs_item",
  "needs_stock_tracking",
  "new_quote",
  "not_a_bundle",
  "not_automatable",
  "not_found",
  "not_listed",
  "not_permitted",
  "not_positive",
  "not_whole",
  "nothing_received_yet",
  "nothing_to_count",
  "nothing_to_record",
  "number_too_large",
  "number_too_small",
  "one_cash_payment",
  "percent_range",
  "percent_too_high",
  "price_above_mrp",
  "product_cost_calculated",
  "product_is_goods",
  "product_missing",
  "profile_not_supported",
  "range_order",
  "range_too_long",
  "reason_required",
  "reason_too_short",
  "receipts_are_available",
  "reference_pair",
  "region_not_supported",
  "required",
  "same_bucket",
  "same_currency",
  "same_warehouse",
  "sandbox_has_no_credentials",
  "sandbox_only",
  "self_reference",
  "series_required",
  "service_holds_no_stock",
  "service_only",
  "tax_code_conflict",
  "too_high",
  "too_large",
  "too_long",
  "too_many",
  "too_many_attributes",
  "too_many_fields",
  "too_many_lines",
  "too_short",
  "unknown_field",
  "unknown_service",
  "unknown_tax_code",
  "unsupported_type",
  "wrong_item",
  "zero",
] as const;
/** Codes with a sentence that names the field (errors.named); the others read "Field: sentence". */
export const NAMED_CODES = [
  "bundle_quantity",
  "choose_option",
  "control_characters",
  "discount_exceeds",
  "duplicate",
  "invalid",
  "invalid_awb",
  "invalid_barcode",
  "invalid_check_digit",
  "invalid_code",
  "invalid_country",
  "invalid_currency",
  "invalid_date",
  "invalid_decimal",
  "invalid_email",
  "invalid_eway_bill",
  "invalid_hsn_sac",
  "invalid_percent",
  "invalid_phone",
  "invalid_rate",
  "invalid_region",
  "invalid_sku",
  "invalid_tax_id",
  "invalid_url",
  "invalid_vehicle",
  "margin_range",
  "must_be_positive",
  "not_found",
  "not_positive",
  "not_whole",
  "number_too_large",
  "number_too_small",
  "percent_range",
  "price_above_mrp",
  "reason_required",
  "reason_too_short",
  "required",
  "too_high",
  "too_large",
  "too_long",
  "too_short",
  "unknown_tax_code",
  "zero",
] as const;
type FieldCode = (typeof FIELD_CODES)[number] | "invalid";
type NamedCode = (typeof NAMED_CODES)[number];
const isNamed = (code: FieldCode): code is NamedCode => (NAMED_CODES as readonly string[]).includes(code);

/** "number_too_small|1" -> the code and its limit. */
function parse(raw: string): { code: FieldCode; limit: string } {
  const [name = "", limit = ""] = raw.split("|");
  return { code: (FIELD_CODES as readonly string[]).includes(name) ? (name as FieldCode) : "invalid", limit };
}

/** Maps the codes of a Zod / RPC field error to sentences, each one once. */
export function useFieldMessages() {
  const t = useTranslations("errors.field");
  return useCallback(
    (codes: readonly string[] | undefined): string[] | undefined => {
      if (!codes?.length) return undefined;
      return [...new Set(codes.map(parse).map(({ code, limit }) => t(code, { limit })))];
    },
    [t]
  );
}

/** The same for a pop-up, which is read away from the field: "Product name is required". */
export function useNamedFieldMessage() {
  const t = useTranslations("errors");
  return useCallback(
    (field: string, raw: string): string => {
      const { code, limit } = parse(raw);
      return isNamed(code) ? t(`named.${code}`, { field, limit }) : t("namedOther", { field, message: t(`field.${code}`, { limit }) });
    },
    [t]
  );
}
