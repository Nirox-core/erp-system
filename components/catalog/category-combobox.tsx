"use client";

import { Check, ChevronsUpDown } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useId, useMemo, useState } from "react";

import { FieldError } from "@/components/catalog/field-hint";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { CATEGORY_MAX_LENGTH, normalizeCategory } from "@/lib/catalog/category";
import { cn } from "@/lib/utils";

export function CategoryCombobox({
  id,
  label,
  name = "category",
  defaultValue = "",
  options,
  disabled,
  fieldErrors,
  onCreated,
  onValueChange,
}: {
  id?: string;
  label: string;
  name?: string;
  defaultValue?: string | null;
  options: string[];
  disabled?: boolean;
  fieldErrors?: string[];
  /** Called when the user saves a newly typed category (refresh facets on the server). */
  onCreated?: (normalized: string) => void;
  onValueChange?: () => void;
}) {
  const t = useTranslations("catalog");
  const reactId = useId();
  const inputId = id ?? reactId;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(defaultValue ?? "");
  const [value, setValue] = useState(defaultValue ?? "");
  const [localOptions, setLocalOptions] = useState(options);

  useEffect(() => {
    setLocalOptions(options);
  }, [options]);

  const normalizedQuery = useMemo(() => normalizeCategory(query), [query]);

  const filtered = useMemo(() => {
    // Same whitespace/case folding as the saved value, so "  cat   dog " finds "Cat Dog".
    const q = (normalizeCategory(query) ?? query.trim()).toLowerCase();
    if (!q) return localOptions;
    return localOptions.filter((c) => c.toLowerCase().includes(q));
  }, [localOptions, query]);

  const exactMatch = useMemo(() => {
    if (!normalizedQuery) return null;
    return localOptions.find((c) => c.toLowerCase() === normalizedQuery.toLowerCase()) ?? null;
  }, [localOptions, normalizedQuery]);

  const showCreate =
    normalizedQuery &&
    !exactMatch &&
    query.trim().length > 0 &&
    normalizedQuery.length <= CATEGORY_MAX_LENGTH;

  const tooLong = query.trim().length > 0 && normalizedQuery !== null && query.trim().length > CATEGORY_MAX_LENGTH;

  function commit(next: string | null) {
    const normalized = normalizeCategory(next);
    const stored = normalized ?? "";
    setValue(stored);
    setQuery(stored);
    setOpen(false);
    onValueChange?.();
    if (normalized && !localOptions.some((c) => c.toLowerCase() === normalized.toLowerCase())) {
      setLocalOptions((prev) => [...prev, normalized].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "accent" })));
      onCreated?.(normalized);
    }
  }

  return (
    <div className="space-y-1.5">
      <Label htmlFor={`${inputId}-trigger`}>{label}</Label>
      <input type="hidden" name={name} value={value} />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            id={`${inputId}-trigger`}
            role="combobox"
            aria-invalid={Boolean(fieldErrors?.length) || undefined}
            aria-describedby={fieldErrors?.length ? `${inputId}-error` : undefined}
            aria-expanded={open}
            aria-haspopup="listbox"
            aria-controls={`${inputId}-list`}
            disabled={disabled}
            className={cn("min-h-11 w-full justify-between font-normal aria-[invalid=true]:border-destructive", !value && "text-muted-foreground")}
          >
            <span className="truncate">{value || t("categoryPlaceholder")}</span>
            <ChevronsUpDown className="ml-2 size-4 shrink-0 opacity-50" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start">
          <div className="border-b p-2">
            <Input
              id={inputId}
              value={query}
              disabled={disabled}
              placeholder={t("categorySearch")}
              aria-label={t("categorySearch")}
              className="min-h-11"
              autoComplete="off"
              aria-invalid={Boolean(fieldErrors?.length) || tooLong || undefined}
              onChange={(e) => {
                const next = e.target.value.slice(0, CATEGORY_MAX_LENGTH + 32);
                setQuery(next);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (exactMatch) commit(exactMatch);
                  else if (showCreate) commit(normalizedQuery);
                }
              }}
            />
          </div>
          <ul id={`${inputId}-list`} role="listbox" className="max-h-60 overflow-y-auto p-1 text-sm">
            {value ? (
              <li role="presentation">
                <button
                  type="button"
                  className="flex min-h-11 w-full cursor-pointer items-center rounded-md px-2 text-left text-muted-foreground hover:bg-accent"
                  onClick={() => commit(null)}
                >
                  {t("categoryClear")}
                </button>
              </li>
            ) : null}
            {filtered.map((cat) => (
              <li key={cat} role="option" aria-selected={cat === value}>
                <button
                  type="button"
                  className="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left hover:bg-accent"
                  onClick={() => commit(cat)}
                >
                  <Check className={cn("size-4 shrink-0", cat === value ? "opacity-100" : "opacity-0")} aria-hidden="true" />
                  {cat}
                </button>
              </li>
            ))}
            {showCreate ? (
              <li role="option" aria-selected={false}>
                <button
                  type="button"
                  className="flex min-h-11 w-full cursor-pointer items-center rounded-md px-2 text-left font-medium hover:bg-accent"
                  onClick={() => commit(normalizedQuery)}
                >
                  {t("categoryCreate", { name: normalizedQuery })}
                </button>
              </li>
            ) : null}
            {!filtered.length && !showCreate ? (
              <li className="px-2 py-4 text-center text-muted-foreground">{t("categoryEmpty")}</li>
            ) : null}
          </ul>
          {tooLong ? <p className="border-t px-3 py-2 text-xs text-destructive">{t("categoryTooLong", { max: CATEGORY_MAX_LENGTH })}</p> : null}
        </PopoverContent>
      </Popover>
      <FieldError id={`${inputId}-error`} messages={fieldErrors} field={name} />
    </div>
  );
}