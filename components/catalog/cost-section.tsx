"use client";

import { useLocale, useTranslations } from "next-intl";

import { ExtraCostsEditor, type ExtraCostRow } from "@/components/catalog/extra-costs-editor";
import type { FormErrors } from "@/components/forms/use-form-errors";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { previewComponents, previewCost, previewMargin, recipeLineCost, typedAmount } from "@/lib/catalog/cost-preview";
import type { ItemKind } from "@/lib/catalog/schemas";
import { formatMoney } from "@/lib/format";

export type RecipePart = { componentProductId: string; sku: string; name: string; itemKind: ItemKind; quantity: string; costPrice: string | null };

/**
 * Purchase price (items) or the cost of every item (Products), extra costs, and the full cost worked out while typing.
 * Rendered only for people who may see costs: the caller decides, nothing here is hidden with CSS.
 */
export function CostSection({
  form,
  currency,
  isBundle,
  isService,
  purchaseCost,
  onPurchaseCost,
  parts,
  extras,
  onExtras,
  sellingPrice,
  defaultsMissing,
}: {
  form: FormErrors;
  currency: string | null;
  isBundle: boolean;
  /** Services are never on a purchase order, so the hint about supplier shipping does not apply. */
  isService: boolean;
  purchaseCost: string;
  onPurchaseCost: (value: string) => void;
  parts: RecipePart[];
  extras: ExtraCostRow[];
  onExtras: (rows: ExtraCostRow[]) => void;
  /** Null for associated items: they are never sold, so there is no margin. */
  sellingPrice: string | null;
  /** The workspace defaults could not be read for this new product. */
  defaultsMissing: boolean;
}) {
  const t = useTranslations("catalog.cost");
  const locale = useLocale();
  const money = (value: string | null | undefined) => (value === null || value === undefined ? t("unknown") : formatMoney(value, currency, locale));

  const lines = parts.map((p) => ({ cost: p.costPrice, quantity: p.quantity }));
  const base = isBundle ? previewComponents(lines) : typedAmount(purchaseCost);
  const cost = previewCost(base, extras);
  const margin = sellingPrice === null ? null : previewMargin(sellingPrice, cost?.total ?? null);

  return (
    <section aria-labelledby="pf-cost-title" className="space-y-3 rounded-md border p-3">
      <h4 id="pf-cost-title" className="text-sm font-medium">{t("title")}</h4>
      {isBundle ? (
        <div className="space-y-2">
          {parts.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noItems")}</p>
          ) : (
            <ul className="divide-y rounded-md border text-sm" aria-label={t("itemsLabel")}>
              {parts.map((p, i) => (
                <li key={p.componentProductId} className="flex items-start justify-between gap-3 px-3 py-2">
                  <span className="min-w-0">
                    <span className="tabular-nums">{p.quantity.trim() || "0"} × </span>
                    {p.name}
                    <span className="block break-all font-mono text-xs tabular-nums text-muted-foreground">{p.sku}</span>
                  </span>
                  <span className="shrink-0 text-right tabular-nums">
                    {money(recipeLineCost(lines[i]!))}
                    {p.costPrice !== null ? <span className="block text-xs text-muted-foreground">{t("each", { amount: money(p.costPrice) })}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="flex justify-between gap-3 text-sm">
            <span className="text-muted-foreground">{t("itemsTotal")}</span>
            <span className="tabular-nums">{money(base)}</span>
          </p>
          {parts.some((p) => p.costPrice === null) ? <p className="text-xs text-muted-foreground">{t("itemWithoutCost")}</p> : null}
        </div>
      ) : (
        <div className="space-y-1.5">
          <Label htmlFor="pf-purchase-cost">{t("purchasePrice")}</Label>
          <Input
            id="pf-purchase-cost"
            data-field="purchaseCost"
            inputMode="decimal"
            autoComplete="off"
            value={purchaseCost}
            aria-describedby={isService ? undefined : "pf-purchase-hint"}
            className="min-h-11 tabular-nums"
            onChange={(e) => onPurchaseCost(e.target.value)}
          />
          {isService ? null : <p id="pf-purchase-hint" className="text-xs text-muted-foreground">{t("purchaseHint")}</p>}
        </div>
      )}

      <div className="space-y-2">
        <h5 className="text-sm font-medium">{t("extraTitle")}</h5>
        {isBundle && parts.some((p) => p.itemKind === "associated") ? <p className="text-xs text-amber-800 dark:text-amber-300">{t("associatedHint")}</p> : null}
        {defaultsMissing ? <p className="text-xs text-amber-800 dark:text-amber-300">{t("defaultsMissing")}</p> : null}
        <ExtraCostsEditor
          rows={extras}
          onChange={onExtras}
          form={form}
          path="extraCosts"
          baseLabel={isBundle ? t("percentOfItems") : t("percentOfPurchase")}
          amounts={extras.map((_, i) => (cost ? formatMoney(cost.extras[i]!, currency, locale) : null))}
        />
      </div>

      <dl className="space-y-1 border-t pt-3 text-sm">
        <div className="flex justify-between gap-3">
          <dt className="font-medium">{t("fullCost")}</dt>
          <dd className="font-semibold tabular-nums" data-testid="full-cost">{money(cost?.total)}</dd>
        </div>
        {sellingPrice !== null ? (
          <div className="flex justify-between gap-3">
            <dt className="text-muted-foreground">{t("margin")}</dt>
            <dd className="tabular-nums" data-testid="margin">{margin === null ? t("unknown") : `${margin}%`}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}
