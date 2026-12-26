"use client";

import { Loader2, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { updateTaxRatesAction } from "@/app/(dashboard)/settings/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { toastSuccess } from "@/components/ui/toaster";
import { formatNumber } from "@/lib/format";
import { normalizeTaxCode } from "@/lib/tax/engine";
import { INDIA_STARTER, MAX_TAX_CODES, taxRateFieldErrors, taxRatesUpdateSchema, ZERO_RATE_CATEGORIES, type ZeroRateCategory } from "@/lib/tax/rates";
import type { TaxRatesDTO } from "@/lib/tax/queries";

type Row = { key: number; code: string; rate: string; category: ZeroRateCategory | "" };

/** Same reading of the rate as the saved value: "0", "0.0" and "0.00" are all 0%. */
const isZeroRate = (rate: string) => /^0{1,3}(\.0{1,2})?$/.test(rate.trim());

const ERROR_CODES = [
  "rate_required",
  "rate_invalid",
  "code_required",
  "code_invalid",
  "code_duplicate",
  "too_many_codes",
  "regime_no_tax",
  "regime_no_codes",
] as const;

export function TaxRatesForm({ initial, canEdit }: { initial: TaxRatesDTO; canEdit: boolean }) {
  const t = useTranslations("settings.taxRates");
  const message = useActionMessage();
  const router = useRouter();
  const locale = useLocale();
  const nextKey = useRef(initial.codes.length);
  const [defaultRate, setDefaultRate] = useState(initial.defaultRate ?? "");
  const [rows, setRows] = useState<Row[]>(() => initial.codes.map((c, key) => ({ key, code: c.code, rate: c.rate, category: c.category ?? "" })));
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
  const [pending, startTransition] = useTransition();
  const readOnly = !canEdit;
  // GSTR-1 table 8 is Indian.
  const showCategories = initial.regime === "IN_GST";
  const savedCategories = new Map(initial.codes.map((c) => [normalizeTaxCode(c.code), c.category]));

  // Counts follow the code, not the row, so a capitals-only rename keeps its count.
  const usage = new Map(
    [...initial.codes, ...initial.unknownCodes].map((c) => [normalizeTaxCode(c.code), c.products])
  );
  const saved = new Set(initial.codes.map((c) => normalizeTaxCode(c.code)));

  const texts = (field: string): string[] | undefined =>
    fieldErrors[field]?.map((code) => {
      const known = ERROR_CODES.find((c) => c === code);
      return known ? t(`errors.${known}`) : t("errors.invalid");
    });
  const invalid = (field: string, id: string) =>
    fieldErrors[field] ? { "aria-invalid": true, "aria-describedby": `${id}-error` } : {};

  function clearErrors() {
    setError(null);
    setFieldErrors({});
  }

  /** A code that was removed and typed again keeps its saved category on the server, so it is shown (and sent) as that. */
  const categoryOf = (row: Row) => row.category || savedCategories.get(normalizeTaxCode(row.code)) || "";

  function change(key: number, patch: Partial<Row>) {
    clearErrors();
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function fillStarter() {
    clearErrors();
    if (!defaultRate.trim()) setDefaultRate(INDIA_STARTER.defaultRate);
    setRows((prev) => {
      const have = new Set(prev.map((r) => normalizeTaxCode(r.code)));
      const missing = INDIA_STARTER.codes.filter((c) => !have.has(normalizeTaxCode(c.code)));
      return [...prev, ...missing.map((c) => ({ key: nextKey.current++, code: c.code, rate: c.rate, category: "" as const }))];
    });
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    clearErrors();
    const payload = {
      expectedUpdatedAt: initial.updatedAt,
      defaultRate,
      codes: initial.usesCodes
        ? rows.map((row) => {
            const category = showCategories && isZeroRate(row.rate) ? categoryOf(row) : "";
            return { code: row.code, rate: row.rate, ...(category ? { category } : {}) };
          })
        : [],
    };
    const parsed = taxRatesUpdateSchema.safeParse(payload);
    if (!parsed.success) {
      setFieldErrors(taxRateFieldErrors(parsed.error));
      setError(t("fixErrors"));
      return;
    }
    startTransition(async () => {
      const result = await updateTaxRatesAction(payload);
      if (!result.ok) {
        setFieldErrors(result.fieldErrors ?? {});
        setError(result.fieldErrors ? t("fixErrors") : message(result));
        return;
      }
      toastSuccess(t("saved"));
      router.refresh();
    });
  }

  return (
    <form onSubmit={onSubmit} className="space-y-6" noValidate>
      {readOnly ? <p className="text-sm text-muted-foreground">{t("readOnly")}</p> : null}

      <dl className="grid gap-3 rounded-md border p-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">{t("profile")}</dt>
          <dd className="font-medium">{initial.name}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("pricesIncludeTax")}</dt>
          <dd className="font-medium">{initial.pricesIncludeTax ? t("yes") : t("no")}</dd>
        </div>
      </dl>

      <fieldset disabled={readOnly || pending} className="min-w-0 space-y-6">
        <div className="max-w-xs space-y-1.5">
          <Label htmlFor="tax-default">{t("defaultRate")}</Label>
          <Input
            id="tax-default"
            inputMode="decimal"
            autoComplete="off"
            value={defaultRate}
            onChange={(e) => {
              clearErrors();
              setDefaultRate(e.target.value);
            }}
            className="min-h-11 tabular-nums"
            {...invalid("defaultRate", "tax-default")}
          />
          <FieldError id="tax-default-error" messages={texts("defaultRate")} />
          <p className="text-xs text-muted-foreground">{t("defaultRateHint")}</p>
        </div>

        {!initial.usesCodes ? (
          <Alert>{t("defaultOnly")}</Alert>
        ) : (
          <section aria-labelledby="tax-codes-title" className="space-y-3">
            <div className="space-y-1">
              <h2 id="tax-codes-title" className="text-sm font-medium">
                {t("codesTitle")}
              </h2>
              <p className="text-xs text-muted-foreground">{t("codesHint")}</p>
            </div>
            {rows.length === 0 ? (
              <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{t("empty")}</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {rows.map((row, i) => {
                  const code = normalizeTaxCode(row.code);
                  const products = usage.get(code) ?? 0;
                  // The server decides again under a lock; this only avoids a refused save.
                  const locked =
                    products > 0 && saved.has(code) && rows.filter((r) => normalizeTaxCode(r.code) === code).length === 1;
                  return (
                    <li key={row.key} className="grid grid-cols-[minmax(0,1fr)_6rem] items-start gap-3 p-3 sm:grid-cols-[minmax(0,1fr)_8rem_12rem]">
                      <div className="space-y-1.5">
                        <Label htmlFor={`tax-code-${row.key}`} className="text-xs text-muted-foreground">
                          {t("code")}
                        </Label>
                        <Input
                          id={`tax-code-${row.key}`}
                          aria-label={t("rowCode", { row: i + 1 })}
                          autoComplete="off"
                          maxLength={40}
                          value={row.code}
                          onChange={(e) => change(row.key, { code: e.target.value })}
                          className="min-h-11 font-mono"
                          {...invalid(`codes.${i}.code`, `tax-code-${row.key}`)}
                        />
                        <FieldError id={`tax-code-${row.key}-error`} messages={texts(`codes.${i}.code`)} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`tax-rate-${row.key}`} className="text-xs text-muted-foreground">
                          {t("rate")}
                        </Label>
                        <Input
                          id={`tax-rate-${row.key}`}
                          aria-label={t("rowRate", { row: i + 1 })}
                          inputMode="decimal"
                          autoComplete="off"
                          value={row.rate}
                          onChange={(e) => change(row.key, { rate: e.target.value })}
                          className="min-h-11 text-right tabular-nums"
                          {...invalid(`codes.${i}.rate`, `tax-rate-${row.key}`)}
                        />
                        <FieldError id={`tax-rate-${row.key}-error`} messages={texts(`codes.${i}.rate`)} />
                      </div>
                      <div className="col-span-2 flex min-h-11 items-center justify-between gap-2 sm:col-span-1 sm:mt-[1.875rem]">
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t("productCount", { count: products })}
                        </span>
                        {canEdit ? (
                          <Button
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            disabled={locked}
                            title={locked ? t("inUseHint") : undefined}
                            aria-label={row.code.trim() ? t("removeCode", { code: row.code.trim() }) : t("removeRow", { row: i + 1 })}
                            onClick={() => {
                              clearErrors();
                              setRows((prev) => prev.filter((r) => r.key !== row.key));
                            }}
                          >
                            {t("remove")}
                          </Button>
                        ) : null}
                      </div>
                      {showCategories && isZeroRate(row.rate) ? (
                        <div className="col-span-full max-w-sm space-y-1.5">
                          <Label htmlFor={`tax-category-${row.key}`} className="text-xs text-muted-foreground">
                            {t("category")}
                          </Label>
                          <NativeSelect
                            id={`tax-category-${row.key}`}
                            aria-label={t("rowCategory", { row: i + 1 })}
                            value={categoryOf(row)}
                            onChange={(e) => change(row.key, { category: ZERO_RATE_CATEGORIES.find((c) => c === e.target.value) ?? "" })}
                            className="min-h-11"
                            {...invalid(`codes.${i}.category`, `tax-category-${row.key}`)}
                          >
                            {/* A saved choice can be changed but not removed. */}
                            {savedCategories.get(code) ? null : <option value="">{t("categories.unset")}</option>}
                            {ZERO_RATE_CATEGORIES.map((c) => <option key={c} value={c}>{t(`categories.${c}`)}</option>)}
                          </NativeSelect>
                          <FieldError id={`tax-category-${row.key}-error`} messages={texts(`codes.${i}.category`)} />
                          <p className="text-xs text-muted-foreground">{t("categoryHint")}</p>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            <FieldError id="tax-codes-error" messages={texts("codes")} />
            {canEdit ? (
              <div className="space-y-1.5">
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={rows.length >= MAX_TAX_CODES}
                    onClick={() => {
                      clearErrors();
                      setRows((prev) => [...prev, { key: nextKey.current++, code: "", rate: "", category: "" }]);
                    }}
                  >
                    <Plus className="size-4" aria-hidden="true" />
                    {t("add")}
                  </Button>
                  {initial.regime === "IN_GST" ? (
                    <Button type="button" variant="outline" className="min-h-11" onClick={fillStarter}>
                      {t("starter")}
                    </Button>
                  ) : null}
                </div>
                {initial.regime === "IN_GST" ? <p className="text-xs text-muted-foreground">{t("starterHint")}</p> : null}
              </div>
            ) : null}
          </section>
        )}

        {initial.unknownCodes.length > 0 ? (
          <section aria-labelledby="tax-unknown-title" className="space-y-2 rounded-md border border-amber-600/40 p-4">
            <h2 id="tax-unknown-title" className="text-sm font-medium">
              {t("unknownTitle")}
            </h2>
            <p className="text-xs text-muted-foreground">{t("unknownHint")}</p>
            <ul className="flex flex-wrap gap-2 text-xs">
              {initial.unknownCodes.map((c) => (
                <li key={c.code} className="rounded-md border px-2 py-1 tabular-nums">
                  <span className="font-mono">{c.code}</span> · {formatNumber(c.products, locale)}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {error ? <Alert variant="destructive">{error}</Alert> : null}
        {canEdit ? (
          <Button type="submit" className="min-h-11">
            {pending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
            {t("save")}
          </Button>
        ) : null}
      </fieldset>
    </form>
  );
}
