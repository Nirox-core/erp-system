"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { formatNumber } from "@/lib/format";
import { taxCodeState, type TaxCodeTable } from "@/lib/tax/rates";

/** A tax override being typed. An empty code means the line's own tax. */
export type TaxChoice = { taxCode: string; taxReason: string; saveTaxOnItem: boolean };
export const NO_TAX_CHOICE: TaxChoice = { taxCode: "", taxReason: "", saveTaxOnItem: false };

/** Option of a saved line: leave its tax as it is. Not a possible tax code (TAX_CODE_PATTERN has no asterisk). */
export const KEEP_TAX = "*";

/** What the server gets when saving: a code, maybe a reason, never a rate. */
export const taxChoicePayload = (c: TaxChoice) => ({
  taxCode: c.taxCode || null,
  taxReason: (c.taxCode && c.taxReason.trim()) || null,
  saveTaxCodeOnItem: c.taxCode !== "" && c.saveTaxOnItem,
});

/** For totals while typing: a half-typed reason must not stop them. */
export const taxChoicePreview = (c: TaxChoice) => ({ taxCode: c.taxCode || null, taxReason: null });

/** What to show for a line whose tax was changed by hand; its reason is optional. */
export function useChangedText() {
  const t = useTranslations("lineTax");
  return (reason: string | null | undefined) => (reason ? t("changed", { reason }) : t("changedPlain"));
}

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

/** Link to the page where rates are set up. A new tab: the bill being typed stays open. */
export function SetUpRatesLink({ children }: { children: ReactNode }) {
  return (
    <Link href="/settings/tax" target="_blank" rel="noopener noreferrer" className="inline-flex min-h-11 items-center text-sm underline underline-offset-4">
      {children}
    </Link>
  );
}

/** Once per form: no rates to choose from yet. */
export function SetUpRates({ table }: { table: TaxCodeTable | undefined }) {
  const t = useTranslations("lineTax");
  return table?.usesCodes && table.codes.length === 0 ? <SetUpRatesLink>{t("setUp", { gst: String(table.isGst) })}</SetUpRatesLink> : null;
}

/** For roles that see the rate but cannot set one up. */
export function RatesMissingNotice({ gst }: { gst: boolean }) {
  return <p className="text-xs text-muted-foreground">{useTranslations("lineTax")("ratesMissing", { gst: String(gst) })}</p>;
}

/**
 * Another code from the tenant's list, with an optional reason. Only rendered for roles with tax.override; the server and
 * Postgres check again. Without configured rates there is nothing to choose: the form shows <SetUpRates> once.
 */
export function LineTaxSelect({
  id,
  name,
  field,
  reasonField = "taxReason",
  table,
  value,
  ownLabel,
  keepLabel,
  canSaveOnItem,
  onChange,
}: {
  id: string;
  /** The item, for screen readers: every line has the same labels. */
  name: string;
  /** Path of the line in the validated form ("lines.0"); "" when the form is the line. */
  field?: string;
  reasonField?: string;
  table: TaxCodeTable | undefined;
  value: TaxChoice;
  /** First option: the line's own tax. */
  ownLabel: string;
  /** Saved lines only: an option that leaves the tax alone (KEEP_TAX). */
  keepLabel?: string;
  /** The line is a catalog item and this person may edit items. */
  canSaveOnItem: boolean;
  onChange: (next: TaxChoice) => void;
}) {
  const t = useTranslations("lineTax");
  const locale = useLocale();
  // Regimes with regions or groups have no codes to choose from.
  if (!table?.usesCodes || table.codes.length === 0) return null;
  const chosen = value.taxCode !== "" && value.taxCode !== KEEP_TAX;
  const state = taxCodeState(chosen ? value.taxCode : null, table);
  const path = (name: string) => (field === undefined ? undefined : field ? `${field}.${name}` : name);
  return (
    <div role="group" aria-label={name} className="space-y-1">
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-code`}>{t("change")}</Label>
          <NativeSelect
            id={`${id}-code`}
            data-field={path("taxCode")}
            className="min-h-11 tabular-nums"
            value={state.kind === "known" ? state.code : value.taxCode}
            onChange={(e) => {
              const taxCode = e.target.value;
              onChange(taxCode && taxCode !== KEEP_TAX ? { ...value, taxCode } : { ...NO_TAX_CHOICE, taxCode });
            }}
          >
            {keepLabel ? <option value={KEEP_TAX}>{keepLabel}</option> : null}
            <option value="">{ownLabel}</option>
            {state.kind === "unknown" ? <option value={value.taxCode}>{t("optionNoRate", { code: value.taxCode })}</option> : null}
            {table.codes.map((row) => (
              <option key={row.code} value={row.code}>
                {t("option", { code: row.code, rate: formatNumber(row.rate, locale) })}
              </option>
            ))}
          </NativeSelect>
        </div>
        {chosen ? (
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-reason`}>{t("reason")}</Label>
            <Input
              id={`${id}-reason`}
              data-field={path(reasonField)}
              value={value.taxReason}
              maxLength={300}
              autoComplete="off"
              className="min-h-11"
              onChange={(e) => onChange({ ...value, taxReason: e.target.value })}
            />
          </div>
        ) : null}
      </div>
      {canSaveOnItem && state.kind === "known" ? (
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-field={path("saveTaxCodeOnItem")}
            className="size-4 shrink-0"
            checked={value.saveTaxOnItem}
            onChange={(e) => onChange({ ...value, saveTaxOnItem: e.target.checked })}
          />
          {t("saveOnItem", { gst: String(table.isGst) })}
        </label>
      ) : null}
    </div>
  );
}
