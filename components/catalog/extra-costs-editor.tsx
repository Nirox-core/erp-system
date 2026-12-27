"use client";

import { Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useRef } from "react";

import { FormFieldError, type FormErrors } from "@/components/forms/use-form-errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { EXTRA_COST_MAX_LINES, type ExtraCostBasis, type ExtraCostLine } from "@/lib/catalog/cost-math";
import { plainAmount } from "@/lib/catalog/cost-preview";

/** `custom`: the name is typed by hand, so typing "Shipping" there does not take the field away. */
export type ExtraCostRow = { key: string; label: string; custom: boolean; basis: ExtraCostBasis; value: string };

const PRESETS = ["shipping", "packaging", "packingCharge"] as const;
const OTHER = "other";

export function toExtraCostRows(lines: readonly ExtraCostLine[]): ExtraCostRow[] {
  return lines.map((l, i) => ({ key: `saved-${i}`, label: l.label, custom: false, basis: l.basis, value: plainAmount(l.value) }));
}

export function extraCostPayload(rows: readonly ExtraCostRow[]): { label: string; basis: ExtraCostBasis; value: string }[] {
  return rows.map(({ label, basis, value }) => ({ label, basis, value }));
}

/** Up to 20 lines of "name, % or amount, value". Used by the product drawer and the workspace defaults. */
export function ExtraCostsEditor({
  rows,
  onChange,
  form,
  path,
  baseLabel,
  amounts,
}: {
  rows: ExtraCostRow[];
  onChange: (rows: ExtraCostRow[]) => void;
  form: FormErrors;
  /** Where the lines are in what is sent: "extraCosts" or "lines". */
  path: "extraCosts" | "lines";
  /** What a percentage is taken from, e.g. "% of purchase price". */
  baseLabel: string;
  /** Each line in money, already formatted; null while it is not known. */
  amounts?: readonly (string | null)[];
}) {
  const t = useTranslations("catalog.extraCosts");
  const tCommon = useTranslations("common");
  const nextKey = useRef(0);
  const addButton = useRef<HTMLButtonElement>(null);
  const names = PRESETS.map((id) => t(`preset.${id}`));

  function change(index: number, patch: Partial<ExtraCostRow>) {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  }

  return (
    <div className="space-y-3">
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">{t("empty")}</p> : null}
      <ul className="space-y-3">
        {rows.map((row, index) => {
          const typed = row.custom || !names.includes(row.label);
          const n = index + 1;
          return (
            <li key={row.key} className="rounded-md border border-dashed p-2" data-testid="extra-cost-line">
              <div role="group" aria-label={t("line", { n })} className="space-y-2">
              <div className="flex items-start gap-2">
                <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                  <div className={typed ? "space-y-1" : "space-y-1 sm:col-span-2"}>
                    <NativeSelect
                      aria-label={t("typeOf")}
                      value={typed ? OTHER : row.label}
                      className="min-h-11"
                      {...(typed ? {} : { "data-field": `${path}.${index}.label` })}
                      onChange={(e) => {
                        const other = e.target.value === OTHER;
                        change(index, { label: other ? "" : e.target.value, custom: other });
                        form.clear(`${path}.${index}.label`);
                      }}
                    >
                      {names.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                      <option value={OTHER}>{t("preset.other")}</option>
                    </NativeSelect>
                  </div>
                  {typed ? (
                    <div className="space-y-1">
                      <Input
                        aria-label={t("nameOf")}
                        data-field={`${path}.${index}.label`}
                        value={row.label}
                        maxLength={80}
                        placeholder={t("namePlaceholder")}
                        autoComplete="off"
                        className="min-h-11"
                        onChange={(e) => change(index, { label: e.target.value, custom: true })}
                      />
                    </div>
                  ) : null}
                  <div className="space-y-1">
                    <NativeSelect
                      aria-label={t("basisOf")}
                      data-field={`${path}.${index}.basis`}
                      value={row.basis}
                      className="min-h-11"
                      onChange={(e) => {
                        change(index, { basis: e.target.value === "percent" ? "percent" : "amount" });
                        // "Too high" depends on the choice made here.
                        form.clear(`${path}.${index}.value`);
                      }}
                    >
                      <option value="percent">{baseLabel}</option>
                      <option value="amount">{t("amount")}</option>
                    </NativeSelect>
                  </div>
                  <div className="space-y-1">
                    <Input
                      aria-label={t("valueOf")}
                      data-field={`${path}.${index}.value`}
                      value={row.value}
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder={row.basis === "percent" ? "%" : "0.00"}
                      className="min-h-11 text-right tabular-nums"
                      onChange={(e) => change(index, { value: e.target.value })}
                    />
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-11 shrink-0 cursor-pointer"
                  aria-label={t("remove", { n })}
                  title={tCommon("remove")}
                  onClick={() => {
                    onChange(rows.filter((_, i) => i !== index));
                    // Errors are kept by position, which now means another line.
                    form.clear(path);
                    // The button that had the focus is gone with its line; "Add" may still be disabled until the next paint.
                    requestAnimationFrame(() => addButton.current?.focus());
                  }}
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              </div>
              {amounts ? <p className="pr-[3.25rem] text-right text-xs tabular-nums text-muted-foreground">{amounts[index] ?? t("unknown")}</p> : null}
              </div>
            </li>
          );
        })}
      </ul>
      <Button
        ref={addButton}
        type="button"
        variant="outline"
        className="min-h-11 cursor-pointer"
        disabled={rows.length >= EXTRA_COST_MAX_LINES}
        onClick={() => {
          nextKey.current += 1;
          onChange([...rows, { key: `new-${nextKey.current}`, label: names[0]!, custom: false, basis: "amount", value: "" }]);
        }}
      >
        <Plus className="size-4" aria-hidden="true" />
        {t("add")}
      </Button>
      {rows.length >= EXTRA_COST_MAX_LINES ? <p className="text-xs tabular-nums text-muted-foreground">{t("full", { max: EXTRA_COST_MAX_LINES })}</p> : null}
      <FormFieldError form={form} name={path} />
    </div>
  );
}
