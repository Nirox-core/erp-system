"use client";

import { Plus, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useContext, useEffect, useState } from "react";

import { loadProductBatchesAction } from "@/app/(dashboard)/inventory/read-actions";
import { FieldError } from "@/components/catalog/field-hint";
import { useActionMessage } from "@/components/settings/use-action-message";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { Alert } from "@/components/ui/alert";
import { ClearErrorsContext, useClearOnRowChange } from "@/components/ui/field-slot";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import type { ActionResultWith } from "@/lib/db/errors";
import { formatDate, formatNumber } from "@/lib/format";
import { batchTotal, bucketRowsSent, newBatchRow, type BatchBucket, type BatchRow } from "@/lib/inventory/batch-rows";
import type { ProductBatchesResult } from "@/lib/inventory/dto";

/** `quantity` = units the user can take from this batch, shown in the picker. */
export type BatchOption = { id: string; batchNumber: string; expiryDate: string; quantity?: string };

/** Batch rows of one stock movement. Shown only for products that track expiry dates. */
export function BatchFields({
  id,
  rows,
  onChange,
  options,
  today,
  allowNew = false,
  warnExpired = false,
  target,
  buckets = false,
  sentRows = buckets ? bucketRowsSent(rows) : rows,
  hint,
  errors,
  field = "batches",
  offset = 0,
  quantityField = "quantity",
}: {
  id: string;
  rows: BatchRow[];
  onChange: (rows: BatchRow[]) => void;
  options: readonly BatchOption[];
  /** Today in the workspace's time zone; null until it is known. */
  today: string | null;
  /** Stock is coming in: a batch the system has not seen yet may be typed. */
  allowNew?: boolean;
  /** Stock is coming in: say so when the batch has already expired. */
  warnExpired?: boolean;
  /** The movement's quantity, which the rows must add up to. */
  target?: string;
  /** Each row says whether its units are good or damaged. */
  buckets?: boolean;
  /** The rows the form sends, in order; the others carry no errors. */
  sentRows?: readonly BatchRow[];
  hint?: string;
  errors?: string[];
  /** Path of the rows in the validated form. */
  field?: string;
  /** Rows of other products sent before these in the same list. */
  offset?: number;
  quantityField?: string;
}) {
  const t = useTranslations("batches");
  const locale = useLocale();
  const fieldMessages = useFieldMessages();
  useClearOnRowChange(useContext(ClearErrorsContext), field, [offset, ...sentRows.map((row) => row.key)].join(" "));
  const day = (value: string) => formatDate(value, locale, "UTC");
  const set = (key: string, patch: Partial<BatchRow>) => onChange(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const total = target === undefined ? null : batchTotal(rows, target);
  const expiryOf = (row: BatchRow) => (row.batchId ? options.find((o) => o.id === row.batchId)?.expiryDate : row.expiryDate) || null;
  const expiredRows = warnExpired && today !== null ? rows.filter((row) => { const e = expiryOf(row); return e !== null && /^\d{4}-/.test(e) && e >= "2000" && e < today; }) : [];

  return (
    <fieldset className="min-w-0 space-y-3 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">{t("fieldsTitle")}</legend>
      <p className="text-xs text-muted-foreground">{hint ?? (allowNew ? t("fieldsHintIn") : t("fieldsHintOut"))}</p>
      {!allowNew && options.length === 0 ? <p className="text-sm text-muted-foreground">{t("noneHere")}</p> : null}
      {rows.map((row, index) => {
        const p = `${id}-${index}`;
        const n = index + 1;
        const position = sentRows.findIndex((sent) => sent.key === row.key);
        const pathOf = (name: string) => (position < 0 ? undefined : `${field}.${offset + position}.${name}`);
        return (
          <div key={row.key} role="group" aria-label={t("rowLabel", { n })} className="space-y-2 border-t pt-3 first-of-type:border-t-0 first-of-type:pt-0">
            <div className="grid gap-2 sm:grid-cols-2">
              {options.length > 0 || !allowNew ? (
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`${p}-batch`}>{t("batch")}</Label>
                  <NativeSelect id={`${p}-batch`} data-field={pathOf(allowNew ? "batchId" : "batchNumber")} value={row.batchId} onChange={(e) => set(row.key, { batchId: e.target.value })} className="min-h-11 tabular-nums">
                    <option value="">{allowNew ? t("newBatch") : t("pickBatch")}</option>
                    {options.map((o) => (
                      <option key={o.id} value={o.id}>
                        {t(today !== null && o.expiryDate < today ? "optionExpired" : "option", { number: o.batchNumber, date: day(o.expiryDate) })}
                        {o.quantity === undefined ? "" : ` · ${formatNumber(o.quantity, locale)}`}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
              {allowNew && !row.batchId ? (
                <>
                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor={`${p}-number`}>{t("batchNumber")}</Label>
                    <Input id={`${p}-number`} data-field={pathOf("batchNumber")} value={row.batchNumber} maxLength={60} autoComplete="off" className="min-h-11 font-mono tabular-nums" onChange={(e) => set(row.key, { batchNumber: e.target.value })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${p}-expiry`}>{t("expiryDate")}</Label>
                    <Input id={`${p}-expiry`} data-field={pathOf("expiryDate")} type="date" value={row.expiryDate} min="2000-01-01" max="2100-12-31" className="min-h-11 tabular-nums" onChange={(e) => set(row.key, { expiryDate: e.target.value })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${p}-mfg`}>{t("mfgDateOptional")}</Label>
                    <Input id={`${p}-mfg`} data-field={pathOf("mfgDate")} type="date" value={row.mfgDate} max={row.expiryDate || "2100-12-31"} className="min-h-11 tabular-nums" onChange={(e) => set(row.key, { mfgDate: e.target.value })} />
                  </div>
                </>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor={`${p}-qty`}>{t("batchQuantity")}</Label>
                <Input
                  id={`${p}-qty`} data-field={pathOf(quantityField)}
                  value={row.quantity}
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder={rows.length === 1 && target ? target.trim().replace(/^[+-]/, "") : undefined}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => set(row.key, { quantity: e.target.value })}
                />
              </div>
              {buckets ? (
                <div className="space-y-1.5">
                  <Label htmlFor={`${p}-bucket`}>{t("condition")}</Label>
                  <NativeSelect id={`${p}-bucket`} value={row.bucket} onChange={(e) => set(row.key, { bucket: e.target.value as BatchBucket })} className="min-h-11">
                    <option value="available">{t("good")}</option>
                    <option value="damaged">{t("damaged")}</option>
                  </NativeSelect>
                </div>
              ) : null}
            </div>
            {expiredRows.includes(row) ? (
              <Alert className="border-amber-600/40 text-amber-800 dark:text-amber-300">{t("alreadyExpired", { date: day(expiryOf(row)!) })}</Alert>
            ) : null}
            {rows.length > 1 ? (
              <Button type="button" variant="ghost" size="sm" className="min-h-11 cursor-pointer" aria-label={t("removeRow", { n })} onClick={() => onChange(rows.filter((r) => r.key !== row.key))}>
                <X className="size-4" aria-hidden="true" />
                {t("remove")}
              </Button>
            ) : null}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11 cursor-pointer" onClick={() => onChange([...rows, newBatchRow()])}>
          <Plus className="size-4" aria-hidden="true" />
          {t("addRow")}
        </Button>
        {total && target ? (
          <p role="status" className={total.matches ? "text-xs tabular-nums text-muted-foreground" : "text-xs font-medium tabular-nums text-amber-800 dark:text-amber-300"}>
            {t("sum", { total: formatNumber(total.total, locale), target: formatNumber(target.trim().replace(/^[+-]/, ""), locale) })}
          </p>
        ) : null}
      </div>
      <FieldError id={`${id}-error`} messages={fieldMessages(errors)} field={field} />
    </fieldset>
  );
}

/** Loads a product's batches while the calling component is on screen, and again when `version` changes. */
export function useProductBatches(productId: string, warehouseId: string | undefined, includeEmpty: boolean, version = "") {
  const key = `${productId}|${warehouseId ?? ""}|${includeEmpty}|${version}`;
  const [state, setState] = useState<{ key: string; result: ActionResultWith<ProductBatchesResult> | null } | null>(null);
  const message = useActionMessage();
  const tErrors = useTranslations("errors");
  useEffect(() => {
    let live = true;
    loadProductBatchesAction({ productId, warehouseId, includeEmpty }).then(
      (result) => { if (live) setState({ key, result }); },
      (err: unknown) => {
        console.error("[batches] load failed", err);
        if (live) setState({ key, result: null });
      }
    );
    return () => { live = false; };
  }, [key, productId, warehouseId, includeEmpty]);
  const current = state?.key === key ? state : null;
  if (!current) return { loading: true, data: null, error: null } as const;
  if (!current.result) return { loading: false, data: null, error: tErrors("noReply") } as const;
  return current.result.ok
    ? ({ loading: false, data: current.result.data, error: null } as const)
    : ({ loading: false, data: null, error: message(current.result) } as const);
}

/** BatchFields with the product's own batches at one location as choices. */
export function ProductBatchFields({
  productId,
  warehouseId,
  bucket = "available",
  ...props
}: Omit<Parameters<typeof BatchFields>[0], "options" | "today"> & {
  productId: string;
  warehouseId: string;
  /** Which quantity of each batch the picker shows; when stock leaves, batches without it are hidden. */
  bucket?: BatchBucket;
}) {
  const t = useTranslations("batches");
  const { loading, data, error } = useProductBatches(productId, warehouseId || undefined, props.allowNew ?? false);
  const options = (data?.batches ?? [])
    .map((b) => ({ id: b.id, batchNumber: b.batchNumber, expiryDate: b.expiryDate, quantity: bucket === "damaged" ? b.damagedQty : b.availableQty }))
    .filter((o) => props.allowNew || Number(o.quantity) > 0 || props.rows.some((r) => r.batchId === o.id));
  if (loading && !props.allowNew) return <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p>;
  // Without the workspace date (loading failed) the UTC date still catches a batch that is clearly past.
  return (
    <>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <BatchFields {...props} options={options} today={data?.today ?? (error ? new Date().toISOString().slice(0, 10) : null)} />
    </>
  );
}
