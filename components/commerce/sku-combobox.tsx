"use client";

import { useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useState, useTransition } from "react";

import { searchProductsAction, type ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatNumber } from "@/lib/format";

export function SkuCombobox({
  id,
  label,
  warehouseId,
  onPick,
  autoFocus,
  placeholder,
}: {
  id?: string;
  label: string;
  warehouseId?: string | null;
  onPick: (hit: ProductSearchHit) => void;
  autoFocus?: boolean;
  placeholder?: string;
}) {
  const t = useTranslations("catalog");
  const message = useActionMessage();
  const locale = useLocale();
  const reactId = useId();
  const inputId = id ?? reactId;
  const listId = `${inputId}-list`;
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<ProductSearchHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    const query = q.trim();
    if (query.length < 1) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      startTransition(async () => {
        const result = await searchProductsAction({ q: query, warehouseId: warehouseId ?? undefined });
        if (!result.ok) {
          setError(message(result));
          setHits([]);
          return;
        }
        setError(null);
        setHits(result.data);
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [q, warehouseId, message]);

  return (
    <div className="space-y-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      <Input
        id={inputId}
        value={q}
        autoFocus={autoFocus}
        autoComplete="off"
        role="combobox"
        aria-expanded={hits.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        placeholder={placeholder ?? t("searchSku")}
        className="min-h-11 font-mono"
        onChange={(e) => setQ(e.target.value)}
      />
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {q.trim() && !pending && hits.length === 0 && !error ? (
        <p className="text-xs text-muted-foreground">{t("noSkuMatches")}</p>
      ) : null}
      {hits.length > 0 ? (
        <ul id={listId} role="listbox" className="max-h-60 overflow-y-auto rounded-md border bg-popover">
          {hits.map((hit) => (
            <li key={hit.id} role="option" aria-selected={false}>
              <button
                type="button"
                className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 px-3 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                onClick={() => {
                  onPick(hit);
                  setQ("");
                  setHits([]);
                }}
              >
                <span>
                  <span className="font-mono tabular-nums">{hit.sku}</span>
                  <span className="text-muted-foreground"> · {hit.name}</span>
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">
                  {formatNumber(hit.available, locale)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
