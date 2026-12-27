"use client";

import { useLocale, useTranslations } from "next-intl";
import { useEffect, useId, useMemo, useRef, useState, useTransition } from "react";

import { searchProductsAction, type ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import { ItemTypeBadge } from "@/components/catalog/item-type-badge";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ProductPurpose } from "@/lib/catalog/schemas";
import { countsStock } from "@/lib/catalog/stock-counted";
import { formatNumber } from "@/lib/format";

export function SkuCombobox({
  id,
  label,
  warehouseId,
  purpose = "sell",
  onPick,
  autoFocus,
  placeholder,
  stockLabel,
  excludeProductIds,
  excludeBundles,
  forBundleProductId,
  errorId,
}: {
  id?: string;
  label: string;
  warehouseId?: string | null;
  /** What the product is picked for: decides which item types are offered. */
  purpose?: ProductPurpose;
  onPick: (hit: ProductSearchHit) => void;
  autoFocus?: boolean;
  placeholder?: string;
  /** When set, available stock is a text+color badge (quotation builder). */
  stockLabel?: string;
  /** Already chosen component ids (bundle builder dedupe). */
  excludeProductIds?: readonly string[];
  /** Hide bundle SKUs from results (component picker). */
  excludeBundles?: boolean;
  /** Bundle being edited — cannot pick itself as a component. */
  forBundleProductId?: string | null;
  /** Id of the message when the choice itself is wrong or missing: marks the search box red. */
  errorId?: string;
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
  const [active, setActive] = useState(0);
  const searchSeq = useRef(0);
  const pickOnArrival = useRef(false);

  // Keyed by content: callers pass a fresh array every render, which must not retrigger the search.
  const excludeKey = (excludeProductIds ?? []).join(",");
  const excluded = useMemo(() => new Set(excludeKey ? excludeKey.split(",") : []), [excludeKey]);

  function filterHits(list: ProductSearchHit[]): ProductSearchHit[] {
    return list.filter((hit) => {
      if (excludeBundles && hit.isBundle) return false;
      if (forBundleProductId && hit.id === forBundleProductId) return false;
      if (excluded.has(hit.id)) return false;
      return true;
    });
  }

  function pick(hit: ProductSearchHit) {
    pickOnArrival.current = false;
    onPick(hit);
    setQ("");
    setHits([]);
  }

  /** Exact code first (what a scanner sends), otherwise the highlighted row. */
  function choose(list: ProductSearchHit[], query: string): ProductSearchHit | undefined {
    const code = query.trim().toLowerCase();
    return list.find((hit) => hit.sku.toLowerCase() === code) ?? list[active] ?? list[0];
  }

  useEffect(() => {
    const query = q.trim();
    const seq = ++searchSeq.current;
    setHits([]);
    if (query.length < 1) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      startTransition(async () => {
        const result = await searchProductsAction({ q: query, warehouseId: warehouseId ?? undefined, purpose });
        if (seq !== searchSeq.current) return;
        if (!result.ok) {
          setError(message(result));
          setHits([]);
          return;
        }
        setError(null);
        const filtered = filterHits(result.data);
        setActive(0);
        const exact = filtered.find((hit) => hit.sku.toLowerCase() === query.toLowerCase());
        // Enter arrived before the results did: take the only sensible match.
        if (pickOnArrival.current && (exact ?? (filtered.length === 1 ? filtered[0] : undefined))) {
          pick((exact ?? filtered[0])!);
          return;
        }
        pickOnArrival.current = false;
        setHits(filtered);
      });
    }, 250);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a search reruns on query / warehouse, not on each new onPick
  }, [q, warehouseId, purpose, message, excludeBundles, forBundleProductId, excluded]);

  return (
    <div className="space-y-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      <Input
        id={inputId}
        aria-invalid={errorId ? true : undefined}
        aria-describedby={errorId}
        value={q}
        autoFocus={autoFocus}
        autoComplete="off"
        role="combobox"
        aria-expanded={hits.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        placeholder={placeholder ?? t("searchSku")}
        className="min-h-11 font-mono"
        aria-activedescendant={hits[active] ? `${listId}-${active}` : undefined}
        onChange={(e) => {
          pickOnArrival.current = false;
          setQ(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            const hit = choose(hits, q);
            if (hit) pick(hit);
            else pickOnArrival.current = q.trim().length > 0;
          } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActive((index) => (hits.length ? (index + step + hits.length) % hits.length : 0));
          }
        }}
      />
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {q.trim() && !pending && hits.length === 0 && !error ? (
        <p className="text-xs text-muted-foreground">{t("noSkuMatches")}</p>
      ) : null}
      {hits.length > 0 ? (
        <ul id={listId} role="listbox" className="max-h-60 overflow-y-auto rounded-md border bg-popover">
          {hits.map((hit, index) => (
            <li key={hit.id} id={`${listId}-${index}`} role="option" aria-selected={index === active} className={index === active ? "bg-accent" : undefined}>
              <button
                type="button"
                className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 px-3 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                onClick={() => pick(hit)}
              >
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono tabular-nums">{hit.sku}</span>
                  {hit.isBundle || hit.itemKind !== "goods" ? <ItemTypeBadge itemKind={hit.itemKind} isBundle={hit.isBundle} className="shrink-0" /> : null}
                  <span className="text-muted-foreground"> · {hit.name}</span>
                </span>
                <span className="shrink-0">
                  {countsStock(hit) ? stockLabel ? (
                    <StatusBadge tone={Number(hit.available) > 0 ? "success" : "warning"}>
                      {stockLabel} <span className="tabular-nums">{formatNumber(hit.available, locale)}</span>
                    </StatusBadge>
                  ) : (
                    <span className="tabular-nums text-muted-foreground">{formatNumber(hit.available, locale)}</span>
                  ) : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}