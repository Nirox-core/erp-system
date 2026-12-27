import "server-only";

import { catalogFailure } from "@/lib/catalog/action-helpers";
import type { ActionFailure } from "@/lib/db/errors";
import { MoneyError } from "@/lib/money/decimal";
import { TaxEngineError } from "@/lib/tax/engine";

import { PricingError } from "./pricing-core";
import { TaxConfigError } from "./pricing";

/**
 * Expected order / POS / invoice failures -> typed ActionFailure. Pricing and tax errors are
 * raised in TypeScript before the RPC; database errors go through catalogFailure (DETAIL only
 * when it is one of our own codes, never Postgres row data). Unexpected errors are logged and
 * rethrown there.
 */
export function ordersFailure(err: unknown, context: string): ActionFailure {
  if (err instanceof PricingError) {
    switch (err.code) {
      case "price_override":
        return { ok: false, error: "price_override", detail: err.detail };
      case "payment_mismatch":
        return { ok: false, error: "payment_mismatch", detail: err.detail };
      case "product_missing":
        return { ok: false, error: "not_found", fieldErrors: { lines: ["product_missing"] } };
      case "price_missing":
        if (err.detail === "unit_price_currency") return { ok: false, error: "price_currency" };
        return { ok: false, error: "invalid_input", fieldErrors: { lines: [err.detail] } };
      case "tax_override":
        console.warn(`[${context}] tax override refused`);
        return { ok: false, error: "forbidden", detail: "tax_override" };
      case "tax_code_save":
        return { ok: false, error: "forbidden", detail: "tax_code_save" };
      case "tax_code_conflict":
        return { ok: false, error: "invalid_input", fieldErrors: { lines: ["tax_code_conflict"] } };
      case "tax_code_unknown":
        return { ok: false, error: "invalid_input", detail: "unknown_tax_code" };
    }
  }
  if (err instanceof TaxEngineError) {
    if (err.code === "discount_exceeds") {
      return { ok: false, error: "invalid_input", fieldErrors: { lines: ["discount_exceeds"] } };
    }
    if (err.code === "invalid_input") return { ok: false, error: "invalid_input", fieldErrors: { lines: ["invalid"] } };
    console.warn(`[${context}] tax configuration: ${err.code}`);
    return { ok: false, error: "tax_config", detail: err.code };
  }
  if (err instanceof TaxConfigError) {
    console.warn(`[${context}] ${err.message}`);
    return { ok: false, error: "tax_config", detail: "regime_unsupported" };
  }
  if (err instanceof MoneyError) return { ok: false, error: "invalid_input" };
  return catalogFailure(err, context);
}
