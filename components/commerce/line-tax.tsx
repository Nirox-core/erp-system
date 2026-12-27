"use client";

import { useLocale, useTranslations } from "next-intl";
import { useContext, type ReactNode } from "react";

import { FieldErrorContext } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { formatNumber } from "@/lib/format";
import { taxCodeState, type TaxCodeTable } from "@/lib/tax/rates";

const REASON_MIN = 3;

/** A tax override being typed: empty strings mean the product's own code. */
export type TaxChoice = { taxCode: string; taxReason: string };
export const NO_TAX_CHOICE: TaxChoice = { taxCode: "", taxReason: "" };

/** A code without its reason cannot be priced or saved yet. */
export const taxChoiceIncomplete = (c: TaxChoice) => c.taxCode !== "" && c.taxReason.trim().length < REASON_MIN;

/** What the server gets: a code and a reason, never a rate. */
export const taxChoicePayload = (c: TaxChoice) =>
  c.taxCode ? { taxCode: c.taxCode, taxReason: c.taxReason.trim() } : { taxCode: null, taxReason: null };

/** Tax code and rate of one document line, with a warning when its code has no rate. */
export function LineTax({ code, rate, fallback = false, children }: { code: string | null; rate: string; fallback?: boolean; children?: ReactNode }) {
  const t = useTranslations("lineTax");
  const locale = useLocale();
  const percent = formatNumber(rate, locale);
  return (
    <div className="space-y-1.5" data-testid="line-tax">
      <p className="break-words text-sm tabular-nums text-muted-foreground">
        {code && !fallback ? t("withCode", { code, rate: percent }) : t("noCode", { rate: percent })}
        {children}
      </p>
      {fallback ? (
        <p role="status" className="break-words rounded-md border border-amber-600/40 px-3 py-2 text-xs tabular-nums text-amber-800 dark:text-amber-300">
          {t("fallback", { code: code ?? "", rate: percent })}
        </p>
      ) : null}
    </div>
  );
}

/** Another code from the tenant's list plus the required reason. Only rendered for Tenant Admin / Operations Manager. */
export function LineTaxOverride({
  id,
  field,
  table,
  value,
  ownLabel,
  onChange,
}: {
  id: string;
  /** Path of the line in the validated form ("lines.0"). */
  field?: string;
  table: TaxCodeTable;
  value: TaxChoice;
  /** First option: the line's own tax. */
  ownLabel: string;
  onChange: (next: TaxChoice) => void;
}) {
  const t = useTranslations("lineTax");
  const locale = useLocale();
  const incomplete = taxChoiceIncomplete(value);
  const state = taxCodeState(value.taxCode || null, table);
  // After a Save the field shows its own message; until then this only marks what is still missing.
  const refused = Boolean(useContext(FieldErrorContext)?.(`${field}.taxReason`));
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-code`}>{t("change")}</Label>
        <NativeSelect
          id={`${id}-code`}
          data-field={field ? `${field}.taxCode` : undefined}
          className="min-h-11 tabular-nums"
          value={state.kind === "known" ? state.code : value.taxCode}
          onChange={(e) => onChange(e.target.value ? { ...value, taxCode: e.target.value } : NO_TAX_CHOICE)}
        >
          <option value="">{ownLabel}</option>
          {state.kind === "unknown" ? <option value={value.taxCode}>{t("optionNoRate", { code: value.taxCode })}</option> : null}
          {table.codes.map((row) => (
            <option key={row.code} value={row.code}>
              {t("option", { code: row.code, rate: formatNumber(row.rate, locale) })}
            </option>
          ))}
        </NativeSelect>
      </div>
      {value.taxCode ? (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-reason`}>{t("reason")}</Label>
          <Input
            id={`${id}-reason`}
            data-field={field ? `${field}.taxReason` : undefined}
            value={value.taxReason}
            maxLength={300}
            required
            aria-invalid={incomplete && !refused ? true : undefined}
            aria-describedby={incomplete ? `${id}-hint` : undefined}
            className="min-h-11"
            onChange={(e) => onChange({ ...value, taxReason: e.target.value })}
          />
          {incomplete ? (
            <p id={`${id}-hint`} className="text-xs text-muted-foreground">
              {t("reasonHint")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
