"use client";

import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";

import { formatDate } from "@/lib/format";
import { listDef, type FieldType, type ListKey } from "@/lib/search/registry";
import { parseDateRange, splitGroupBy, type RuleOp, type SearchChip } from "@/lib/search/state";
import { fieldMessage, formatPeriod, opMessage, valueMessage } from "@/lib/search/ui";

export type SearchOption = { value: string; label: string };
/** Names for the values of a filter or grouping that only the page knows: locations, stores, people, categories. */
export type SearchOptions = Readonly<Record<string, readonly SearchOption[]>>;

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;
/** Groupings named differently from the filter with the same values. */
const SAME_VALUES: Record<string, string> = { warehouse: "warehouseId", warehouseId: "warehouse", supplier: "supplierId", taxCode: "tax" };

export type SearchLabels = {
  field: (field: string) => string;
  value: (field: string, value: string) => string;
  /** A grouping as it is chosen: "Status", "Order date: by month". */
  group: (entry: string) => string;
  /** The header of one group. `label` is what the server read; without it the key is translated. */
  groupKey: (entry: string, key: string | null, label: string | null) => string;
  op: (type: FieldType, op: RuleOp) => string;
  chip: (chip: SearchChip) => string;
};

export function useSearchLabels(listKey: ListKey, view: string, options: SearchOptions): SearchLabels {
  const t = useTranslations();
  const locale = useLocale();
  return useMemo(() => {
    const def = listDef(listKey, view);
    const translate = (key: string): string | null => (t.has(key as "search.none") ? t(key as "search.none") : null);
    const field = (name: string) => translate(fieldMessage(listKey, view, name)) ?? name;
    const date = (iso: string) => formatDate(iso, locale, "UTC");

    const value = (name: string, v: string): string => {
      const own = options[name] ?? options[SAME_VALUES[name] ?? ""];
      const named = own?.find((o) => o.value === v)?.label;
      if (named) return named;
      const filter = def?.filters[name];
      if (filter?.kind === "date") {
        const range = parseDateRange(v);
        if (range?.from && range.to) return range.from === range.to ? date(range.from) : t("search.range", { from: date(range.from), to: date(range.to) });
        if (range?.from) return t("search.rangeFrom", { from: date(range.from) });
        if (range?.to) return t("search.rangeTo", { to: date(range.to) });
      }
      const message = valueMessage(listKey, view, name, v);
      const words = message && translate(message);
      if (words) return words;
      // `code:GST5` of the tax filter; an id without a name (a deleted or unlisted record) is cut to what a person can compare.
      return UUID.test(v) ? `${v.slice(0, 8)}…` : v.replace(/^code:/, "");
    };

    const group = (entry: string) => {
      const { field: name, bucket } = splitGroupBy(entry);
      return bucket ? t("search.period", { field: field(name), bucket: t(`search.bucket.${bucket}`) }) : field(name);
    };

    const op = (type: FieldType, name: RuleOp) => translate(opMessage(type, name)) ?? name;

    return {
      field, value, group, op,
      groupKey: (entry, key, label) => {
        if (key === null) return t("search.none");
        const { field: name, bucket } = splitGroupBy(entry);
        if (bucket) {
          const period = formatPeriod(entry, key, locale);
          return bucket === "week" ? t("search.weekOf", { date: period }) : period;
        }
        return label ?? value(name, key);
      },
      chip: (chip) => {
        if (chip.kind === "q") return chip.values[0];
        if (chip.kind === "group") return t("search.chipGroup", { field: group(chip.bucket ? `${chip.field}:${chip.bucket}` : chip.field) });
        if (chip.kind === "filter") {
          if (def?.filters[chip.field]?.kind === "flag") return field(chip.field);
          return t("search.chip", { field: field(chip.field), value: chip.values.map((v) => value(chip.field, v)).join(t("search.or")) });
        }
        const type = def?.fields[chip.field]?.type ?? "text";
        const shown = chip.values.map((v) => (type === "date" ? date(v) : v));
        const parts = { field: field(chip.field), op: op(type, chip.op) };
        if (!shown.length) return t("search.chipRuleEmpty", parts);
        return t("search.chipRule", { ...parts, value: shown.length === 2 ? t("search.and", { from: shown[0]!, to: shown[1]! }) : shown[0]! });
      },
    };
  }, [listKey, view, options, t, locale]);
}
