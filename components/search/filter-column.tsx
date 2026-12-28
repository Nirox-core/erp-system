"use client";

import { ChevronRight, Filter } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { FilterDef } from "@/lib/search/registry";
import { checkSearch, parseDateRange, SearchInputError, toSearchInput, type SearchState } from "@/lib/search/state";
import { offeredFilters, setFilter, toggleFilter } from "@/lib/search/ui";
import { cn } from "@/lib/utils";

import { CheckRow, PanelColumn, ROW } from "./panel-parts";
import { RuleBuilder } from "./rule-builder";
import type { ListSearch } from "./use-list-search";
import type { SearchLabels, SearchOption, SearchOptions } from "./use-search-labels";

type Props = {
  search: ListSearch;
  labels: SearchLabels;
  options: SearchOptions;
  /** Filters the page does not offer; a link that has one still shows its chip. */
  hidden: readonly string[];
  /** Filters without a list of values that may be typed in. */
  typed: readonly string[];
  state: SearchState;
  onChange: (next: SearchState) => void;
};
type Choice = { key: string; def: FilterDef; values: readonly SearchOption[] };

const LONG_LIST = 12;

export function FilterColumn({ search, labels, options, hidden, typed, state, onChange }: Props) {
  const t = useTranslations("search");
  const offered = offeredFilters(search.def, search.role).filter(([key]) => !hidden.includes(key));
  const flags = offered.filter(([, def]) => def.kind === "flag");
  const choices = offered.flatMap(([key, def]): Choice[] => {
    if (def.kind === "flag") return [];
    const values = options[key] ?? (def.kind === "enum" ? def.values.map((value) => ({ value, label: labels.value(key, value) })) : []);
    // Nothing to choose from (no store yet) and nothing to type: only shown while a link uses it.
    return def.kind === "date" || values.length || typed.includes(key) || state.filters[key] ? [{ key, def, values }] : [];
  });

  return (
    <PanelColumn title={t("filters")} icon={<Filter aria-hidden="true" />} className="pb-8">
      {flags.map(([key]) => (
        <CheckRow key={key} checked={Boolean(state.filters[key])} onClick={() => onChange(toggleFilter(state, key, "true"))}>
          {labels.field(key)}
        </CheckRow>
      ))}
      {choices.map((choice, i) => (
        <FilterGroup key={choice.key} choice={choice} startOpen={i === 0 || Boolean(state.filters[choice.key])} search={search} labels={labels} canType={typed.includes(choice.key)} state={state} onChange={onChange} />
      ))}
      <RuleBuilder search={search} labels={labels} state={state} onChange={onChange} />
    </PanelColumn>
  );
}

function FilterGroup({ choice, startOpen, search, labels, canType, state, onChange }: {
  choice: Choice; startOpen: boolean; search: ListSearch; labels: SearchLabels; canType: boolean; state: SearchState; onChange: (next: SearchState) => void;
}) {
  const t = useTranslations("search");
  const id = useId();
  const [open, setOpen] = useState(startOpen);
  const [find, setFind] = useState("");
  const { key, def, values } = choice;
  const name = labels.field(key);
  const chosen = state.filters[key] ?? [];
  // A value from a link that is not on offer (an archived store, a removed code) can still be seen and taken off.
  const all = [...values, ...chosen.filter((v) => def.kind !== "date" && !values.some((o) => o.value === v)).map((value) => ({ value, label: labels.value(key, value) }))];
  const shown = find ? all.filter((o) => o.label.toLowerCase().includes(find.trim().toLowerCase())) : all;

  return (
    <div>
      <button type="button" data-nav className={cn(ROW, "font-medium")} aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
        <ChevronRight aria-hidden="true" className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {chosen.length ? <span className="rounded-full bg-muted px-2 text-xs tabular-nums text-muted-foreground">{chosen.length}</span> : null}
      </button>
      {open ? (
        <div id={id} role="group" aria-label={name} className="pl-4">
          {def.kind === "date" ? (
            <DateRange name={name} value={chosen[0] ?? ""} onChange={(v) => onChange(setFilter(state, key, v ? [v] : []))} />
          ) : (
            <>
              {all.length > LONG_LIST ? (
                <Input aria-label={t("findOption", { field: name })} placeholder={t("findOption", { field: name })} value={find} onChange={(e) => setFind(e.target.value)} className="mb-1 min-h-11 sm:min-h-8" autoComplete="off" />
              ) : null}
              <div className={cn(all.length > LONG_LIST && "max-h-56 overflow-y-auto")}>
                {shown.map((o) => (
                  <CheckRow key={o.value} checked={chosen.includes(o.value)} onClick={() => onChange(toggleFilter(state, key, o.value))}>
                    {o.label}
                  </CheckRow>
                ))}
                {find && !shown.length ? <p className="px-2 py-1 text-sm text-muted-foreground">{t("noOption")}</p> : null}
              </div>
              {canType ? <TypedValue search={search} filter={key} name={name} state={state} onChange={onChange} /> : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function DateRange({ name, value, onChange }: { name: string; value: string; onChange: (value: string) => void }) {
  const t = useTranslations("search");
  const id = useId();
  const range = parseDateRange(value);
  const applied = `${range?.from ?? ""}..${range?.to ?? ""}`;
  const [draft, setDraft] = useState({ applied, from: range?.from ?? "", to: range?.to ?? "" });
  // The chip was removed or a favourite was opened: show those dates.
  if (draft.applied !== applied) setDraft({ applied, from: range?.from ?? "", to: range?.to ?? "" });

  function change(from: string, to: string) {
    const next = `${from}..${to}`;
    // Half a date or an end before its start waits for the rest.
    const usable = next === ".." || parseDateRange(next) !== null;
    setDraft({ applied: usable ? next : applied, from, to });
    if (usable && next !== applied) onChange(next === ".." ? "" : next);
  }
  const invalid = !!draft.from && !!draft.to && draft.from > draft.to;
  return (
    <div className="grid grid-cols-2 gap-2 px-2 pb-2 sm:max-xl:grid-cols-1">
      <div className="min-w-0 space-y-1">
        <Label htmlFor={`${id}-from`}>{t("from")}</Label>
        <Input id={`${id}-from`} type="date" aria-label={`${name}: ${t("from")}`} value={draft.from} onChange={(e) => change(e.target.value, draft.to)} className="min-h-11 px-2 tabular-nums sm:min-h-9" />
      </div>
      <div className="min-w-0 space-y-1">
        <Label htmlFor={`${id}-to`}>{t("to")}</Label>
        <Input id={`${id}-to`} type="date" aria-label={`${name}: ${t("to")}`} aria-invalid={invalid || undefined} aria-describedby={invalid ? `${id}-order` : undefined} value={draft.to} onChange={(e) => change(draft.from, e.target.value)} className="min-h-11 px-2 tabular-nums sm:min-h-9" />
      </div>
      {invalid ? <p id={`${id}-order`} role="alert" className="col-span-full text-xs text-destructive">{t("badRange")}</p> : null}
    </div>
  );
}

/** An id, a courier or a source the page has no list of. */
function TypedValue({ search, filter, name, state, onChange }: { search: ListSearch; filter: string; name: string; state: SearchState; onChange: (next: SearchState) => void }) {
  const t = useTranslations("search");
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);

  function add() {
    const value = text.trim();
    if (!value) return;
    const next = setFilter(state, filter, [...new Set([...(state.filters[filter] ?? []), value])]);
    try {
      onChange(checkSearch(search.listKey, search.view, toSearchInput(next), search.role));
    } catch (err) {
      if (!(err instanceof SearchInputError)) throw err;
      setBad(true);
      return;
    }
    setText("");
    setBad(false);
  }
  return (
    <form className="space-y-1 px-2 pb-2" onSubmit={(e) => { e.preventDefault(); add(); }}>
      <div className="flex gap-2">
        <Input aria-label={name} placeholder={t("typeValue")} aria-invalid={bad || undefined} value={text} onChange={(e) => { setText(e.target.value); setBad(false); }} maxLength={120} autoComplete="off" className="min-h-11 min-w-0 flex-1 sm:min-h-8" />
        <Button type="submit" variant="outline" className="min-h-11 cursor-pointer sm:min-h-8">{t("addValue")}</Button>
      </div>
      {bad ? <p role="alert" className="text-xs text-destructive">{t("badValue", { field: name })}</p> : null}
    </form>
  );
}
