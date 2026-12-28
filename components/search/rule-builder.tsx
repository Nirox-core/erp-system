"use client";

import { ChevronRight, Plus } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useRef, useState } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { MAX_RULES, OPS_BY_TYPE, type RuleOp, type SearchProblem, type SearchRule, type SearchState } from "@/lib/search/state";
import { addRule, offeredFields } from "@/lib/search/ui";
import { cn } from "@/lib/utils";

import { ROW } from "./panel-parts";
import type { ListSearch } from "./use-list-search";
import type { SearchLabels } from "./use-search-labels";

/** "Add custom filter": one field, one condition, one value (two for "between"). */
export function RuleBuilder({ search, labels, state, onChange }: { search: ListSearch; labels: SearchLabels; state: SearchState; onChange: (next: SearchState) => void }) {
  const t = useTranslations("search");
  const id = useId();
  const fields = offeredFields(search.def, search.role);
  const [open, setOpen] = useState(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const [field, setField] = useState(fields[0]?.[0] ?? "");
  const [op, setOp] = useState<RuleOp>(OPS_BY_TYPE[fields[0]?.[1].type ?? "text"][0]!);
  const [ends, setEnds] = useState<[string, string]>(["", ""]);
  const form = useFormErrors({
    groupKey: "search-rule",
    sentence: (_field, code) => (t.has(`problem.${code}` as "problem.shape") ? t(`problem.${code}` as "problem.shape") : null),
  });
  const type = search.def.fields[field]?.type ?? "text";
  const ops = OPS_BY_TYPE[type];
  const full = state.rules.length >= MAX_RULES;
  const inputType = type === "date" ? "date" : "text";

  useEffect(() => {
    if (!open) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const frame = requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  function chooseField(next: string) {
    const nextType = search.def.fields[next]?.type ?? "text";
    setField(next);
    if (!OPS_BY_TYPE[nextType].includes(op)) setOp(OPS_BY_TYPE[nextType][0]!);
    if (nextType !== type) setEnds(["", ""]);
    form.clear();
  }

  function add(event: React.FormEvent) {
    event.preventDefault();
    const rule: SearchRule = op === "is_empty" ? { field, op } : { field, op, value: op === "between" ? ends : ends[0] };
    const result = addRule(search.listKey, state, rule, search.role);
    if ("problem" in result) {
      const at: Partial<Record<SearchProblem | "forbidden", string>> = { unknown_field: "field", forbidden: "field", unknown_operator: "op", invalid_value: "value" };
      const place = at[result.problem];
      if (place) form.show({ [place]: result.problem });
      else form.say(t(`problem.${result.problem}`));
      return;
    }
    form.clear();
    setEnds(["", ""]);
    onChange(result.state);
  }

  return (
    <div className="border-t pt-1">
      <button type="button" data-nav className={cn(ROW, "font-medium")} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <ChevronRight aria-hidden="true" className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
        {t("custom")}
      </button>
      {open ? (
        <ErrorForm form={form} onSubmit={add} onAttach={(el) => { formRef.current = el; }} aria-label={t("custom")} className="px-2 pb-6">
          <fieldset disabled={full} className="grid gap-2">
            {full ? <p className="text-xs text-muted-foreground">{t("rulesFull", { max: MAX_RULES })}</p> : null}
            <div className="space-y-1">
              <Label htmlFor={`${id}-field`}>{t("ruleField")}</Label>
              <NativeSelect id={`${id}-field`} name="field" className="min-h-11 sm:min-h-9" value={field} onChange={(e) => chooseField(e.target.value)}>
                {fields.map(([key]) => <option key={key} value={key}>{labels.field(key)}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}-op`}>{t("ruleOp")}</Label>
              <NativeSelect id={`${id}-op`} name="op" className="min-h-11 sm:min-h-9" value={op} onChange={(e) => { setOp(e.target.value as RuleOp); form.clear(); }}>
                {ops.map((o) => <option key={o} value={o}>{labels.op(type, o)}</option>)}
              </NativeSelect>
            </div>
            {op === "is_empty" ? null : (
              <div className="space-y-1">
                <Label htmlFor={`${id}-value`}>{t("ruleValue")}</Label>
                <Input
                  id={`${id}-value`} name="value" type={inputType} inputMode={type === "number" ? "decimal" : undefined} autoComplete="off" maxLength={200}
                  className="min-h-11 tabular-nums sm:min-h-9" value={ends[0]} onChange={(e) => setEnds([e.target.value, ends[1]])}
                />
              </div>
            )}
            {op === "between" ? (
              <div className="space-y-1">
                <Label htmlFor={`${id}-to`}>{t("ruleTo")}</Label>
                <Input
                  id={`${id}-to`} name="valueTo" type={inputType} inputMode={type === "number" ? "decimal" : undefined} autoComplete="off" maxLength={200}
                  className="min-h-11 tabular-nums sm:min-h-9" value={ends[1]} onChange={(e) => { setEnds([ends[0], e.target.value]); form.clear("value"); }}
                />
              </div>
            ) : null}
            <Button type="submit" variant="outline" className="min-h-11 cursor-pointer sm:min-h-9">
              <Plus aria-hidden="true" />
              {t("addRule")}
            </Button>
          </fieldset>
        </ErrorForm>
      ) : null}
    </div>
  );
}
