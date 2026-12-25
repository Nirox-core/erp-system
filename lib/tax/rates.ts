/**
 * Tenant tax rates (tax_profiles.config `default_rate` + `rates`): validation and the pure rules shared
 * by the Settings form, the server action and the unit tests. No I/O; relative `.ts` imports only.
 */
import { z } from "zod";

import { formatUnits, parseUnits } from "../money/decimal.ts";
import { normalizeTaxCode, regimeUsesTaxCodes } from "./engine.ts";

export const MAX_TAX_CODES = 30;
/** Same characters as products.tax_code (products_tax_code_format). */
export const TAX_CODE_PATTERN = /^[A-Za-z0-9._ -]{1,40}$/;
/** At most 2 decimals, so an Indian rate always splits evenly into CGST + SGST at 4 decimals. */
const RATE_PATTERN = /^\d{1,3}(\.\d{1,2})?$/;

export type TaxCodeRate = { code: string; rate: string };

/** Common current GST slabs, offered as a starting point only (never saved without the admin). */
export const INDIA_STARTER: { defaultRate: string; codes: readonly TaxCodeRate[] } = {
  defaultRate: "18",
  codes: [
    { code: "GST0", rate: "0" },
    { code: "GST5", rate: "5" },
    { code: "GST18", rate: "18" },
    { code: "GST40", rate: "40" },
  ],
};

const rateSchema = z
  .string()
  .trim()
  .min(1, "rate_required")
  .regex(RATE_PATTERN, "rate_invalid")
  .refine((v) => !RATE_PATTERN.test(v) || parseUnits(v) <= parseUnits("100"), "rate_invalid")
  .transform((v) => (RATE_PATTERN.test(v) ? formatUnits(parseUnits(v)) : v));

export const taxRatesUpdateSchema = z.object({
  /** updated_at the form was loaded with; a mismatch returns `stale` instead of overwriting. */
  expectedUpdatedAt: z.iso.datetime(),
  defaultRate: rateSchema,
  codes: z
    .array(
      z.object({
        code: z.string().trim().min(1, "code_required").regex(TAX_CODE_PATTERN, "code_invalid"),
        rate: rateSchema,
      })
    )
    .max(MAX_TAX_CODES, "too_many_codes")
    .superRefine((rows, ctx) => {
      const seen = new Set<string>();
      rows.forEach((row, index) => {
        const key = normalizeTaxCode(row.code);
        if (key && seen.has(key)) ctx.addIssue({ code: "custom", path: [index, "code"], message: "code_duplicate" });
        seen.add(key);
      });
    }),
});
export type TaxRatesUpdateInput = z.input<typeof taxRatesUpdateSchema>;

/** Issues keyed by full path ("defaultRate", "codes.2.rate"), so each message shows on its own row. */
export function taxRateFieldErrors(error: z.ZodError): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const issue of error.issues) (out[issue.path.join(".")] ??= []).push(issue.message);
  return out;
}

const rateText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : null;

/** Reads the two rate keys out of a stored config (jsonb: shape not trusted). */
export function readTaxRates(config: Record<string, unknown> | null): { defaultRate: string | null; codes: TaxCodeRate[] } {
  const rates = config?.rates;
  const entries = rates && typeof rates === "object" && !Array.isArray(rates) ? Object.entries(rates) : [];
  return {
    defaultRate: rateText(config?.default_rate),
    codes: entries.map(([code, rate]) => ({ code, rate: rateText(rate) ?? "" })),
  };
}

/** What product screens need to show a code with its rate. */
export type TaxCodeTable = { usesCodes: boolean; defaultRate: string | null; codes: TaxCodeRate[] };

/** none = default rate applies; unknown = the code has no rate; plain = this regime does not use codes. */
export type TaxCodeState = { kind: "none" } | { kind: "known"; code: string; rate: string } | { kind: "unknown" | "plain"; code: string };

export function taxCodeState(taxCode: string | null, table: TaxCodeTable | null): TaxCodeState {
  if (!taxCode) return { kind: "none" };
  if (!table?.usesCodes) return { kind: "plain", code: taxCode };
  const known = table.codes.find((r) => normalizeTaxCode(r.code) === normalizeTaxCode(taxCode));
  return known ? { kind: "known", ...known } : { kind: "unknown", code: taxCode };
}

/** Codes that no longer exist after a save. Capitals are ignored, so gst5 -> GST5 removes nothing. */
export function removedTaxCodes(before: readonly TaxCodeRate[], after: readonly TaxCodeRate[]): string[] {
  const kept = new Set(after.map((r) => normalizeTaxCode(r.code)));
  return before.map((r) => r.code).filter((code) => !kept.has(normalizeTaxCode(code)));
}

const hasEntries = (value: unknown): boolean => !!value && typeof value === "object" && Object.keys(value).length > 0;

/** True while a workspace has nothing to charge for an item without its own rate. */
export function needsTaxSetup(regime: string, config: Record<string, unknown> | null): boolean {
  if (regime === "NONE" || readTaxRates(config).defaultRate !== null) return false;
  if (regimeUsesTaxCodes(regime)) return true;
  return !(hasEntries(config?.rates_by_region) || hasEntries(config?.components_by_region) || hasEntries(config?.groups));
}
