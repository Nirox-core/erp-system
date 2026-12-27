"use client";

import { Layers, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { MAX_GROUPS, type SearchState } from "@/lib/search/state";
import { offeredGroups, toggleGroup } from "@/lib/search/ui";

import { CheckRow, columnOf, keepFocusIn, PanelColumn } from "./panel-parts";
import type { ListSearch } from "./use-list-search";
import type { SearchLabels } from "./use-search-labels";

export function GroupColumn({ search, labels, state, onChange }: { search: ListSearch; labels: SearchLabels; state: SearchState; onChange: (next: SearchState) => void }) {
  const t = useTranslations("search");
  const id = useId();
  const [picked, setPicked] = useState("");
  const { quick, custom } = offeredGroups(search.def, search.role);
  const full = state.groupBy.length >= MAX_GROUPS;
  const rows = [...quick, ...state.groupBy.filter((entry) => !quick.includes(entry))];
  const open = custom.filter((entry) => !state.groupBy.includes(entry));
  const choice = open.includes(picked) ? picked : "";

  return (
    <PanelColumn title={t("groupBy")} icon={<Layers aria-hidden="true" />}>
      {rows.map((entry) => {
        const level = state.groupBy.indexOf(entry);
        return (
          <CheckRow key={entry} checked={level >= 0} disabled={full && level < 0} onClick={(e) => { keepFocusIn(columnOf(e.currentTarget)); onChange(toggleGroup(state, entry)); }}>
            {labels.group(entry)}
            {level >= 0 && state.groupBy.length > 1 ? <span className="ml-2 text-xs tabular-nums text-muted-foreground">{level + 1}</span> : null}
          </CheckRow>
        );
      })}
      {full ? <p className="px-2 text-xs text-muted-foreground">{t("groupsFull", { max: MAX_GROUPS })}</p> : null}
      {custom.length ? (
        <form
          className="space-y-1 border-t px-2 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!choice) return;
            onChange(toggleGroup(state, choice));
            setPicked("");
          }}
        >
          <Label htmlFor={id}>{t("customGroup")}</Label>
          <fieldset disabled={full} className="flex gap-2">
            <NativeSelect id={id} value={choice} onChange={(e) => setPicked(e.target.value)} className="min-h-11 min-w-0 flex-1 sm:min-h-9">
              <option value="">{t("pickGroup")}</option>
              {open.map((entry) => <option key={entry} value={entry}>{labels.group(entry)}</option>)}
            </NativeSelect>
            <Button type="submit" variant="outline" size="icon" aria-label={t("addGroup")} disabled={!choice} className="min-h-11 min-w-11 cursor-pointer sm:min-h-9 sm:min-w-9">
              <Plus aria-hidden="true" />
            </Button>
          </fieldset>
        </form>
      ) : null}
    </PanelColumn>
  );
}
