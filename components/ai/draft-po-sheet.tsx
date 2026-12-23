"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { createDraftPoFromForecastAction } from "@/app/(dashboard)/ai/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { ForecastDraftPoResult, ForecastRunDto } from "@/lib/ai/dto";
import type { ForecastItem } from "@/lib/ai/forecast-core";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { formatMoney, formatNumber } from "@/lib/format";
import { UNITS, formatUnits, isPlainDecimal, lineGross, parseUnits, sumUnits } from "@/lib/money/decimal";

import { useOutcomeMessage } from "./use-ai-message";
import { useAiRequest } from "./use-ai-request";

/** A purchase order holds 200 lines (forecastDraftPoSchema). */
const MAX_LINES = 200;
export type SupplierGroup = { supplierId: string; supplierName: string; currency: string; items: ForecastItem[] };

/** SKUs to order, grouped by the preferred supplier. SKUs without one cannot become a purchase order here. */
export function groupBySupplier(run: ForecastRunDto): { groups: SupplierGroup[]; unassigned: number } {
  const groups = new Map<string, SupplierGroup>();
  let unassigned = 0;
  for (const item of run.items) {
    if (parseUnits(item.recommendedQty) <= UNITS.ZERO) continue;
    if (!item.supplierId) {
      unassigned += 1;
      continue;
    }
    const group = groups.get(item.supplierId) ?? { supplierId: item.supplierId, supplierName: item.supplierName ?? "—", currency: item.supplierCurrency ?? run.baseCurrency, items: [] };
    group.items.push(item);
    groups.set(item.supplierId, group);
  }
  return { groups: [...groups.values()], unassigned };
}

type Line = { productId: string; quantity: string; unitPrice: string };
const positive = (v: string) => isPlainDecimal(v.trim()) && parseUnits(v.trim()) > UNITS.ZERO;

export function DraftPoSheet({ run: forecast, group, warehouses, onClose }: { run: ForecastRunDto; group: SupplierGroup; warehouses: WarehouseDTO[]; onClose: () => void }) {
  const t = useTranslations("ai");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const outcomeMessage = useOutcomeMessage();
  const { pending, run } = useAiRequest();
  const items = useMemo(() => group.items.slice(0, MAX_LINES), [group.items]);
  const [warehouseId, setWarehouseId] = useState(warehouses[0]?.id ?? "");
  const [lines, setLines] = useState<Record<string, Line>>(() =>
    Object.fromEntries(items.map((i) => [i.productId, {
      productId: i.productId,
      quantity: i.recommendedQty,
      // A price in another currency is not this supplier's price: leave it for the buyer to fill in.
      unitPrice: i.unitPrice !== null && i.priceCurrency === group.currency ? i.unitPrice : "",
    }]))
  );
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<ForecastDraftPoResult | null>(null);

  // Blank or 0 leaves a SKU out; anything else must be a real quantity with a price.
  const wanted = items.map((i) => lines[i.productId]).filter((l) => !/^0*(\.0*)?$/.test(l.quantity.trim()));
  const invalid = wanted.some((l) => !positive(l.quantity) || !isPlainDecimal(l.unitPrice.trim()) || l.unitPrice.trim().startsWith("-"));
  const total = invalid ? null : formatUnits(sumUnits(wanted.map((l) => lineGross(parseUnits(l.quantity.trim()), parseUnits(l.unitPrice.trim()), 2))), 2);
  const alreadyDrafted = items.filter((i) => parseUnits(i.inDraft) > UNITS.ZERO).length;

  const edit = (productId: string, patch: Partial<Line>) => setLines((all) => ({ ...all, [productId]: { ...all[productId], ...patch } }));

  async function submit() {
    if (wanted.length === 0 || !warehouseId) return setError(t("po.needLines"));
    if (invalid) return setError(t("po.invalidLines"));
    setError(null);
    const input = {
      forecastRunId: forecast.id, supplierId: group.supplierId, warehouseId,
      lines: wanted.map((l) => ({ productId: l.productId, quantity: l.quantity.trim(), unitPrice: l.unitPrice.trim() })),
    };
    const outcome = await run("draft-po", input, (idempotencyKey) => createDraftPoFromForecastAction({ ...input, idempotencyKey }));
    if (!outcome) return;
    if (outcome.kind === "lost") {
      // The order may exist: the refreshed run then lists it, and the same input keeps its key.
      setError(t("po.lost"));
      router.refresh();
      return;
    }
    if (outcome.kind !== "ok") return setError(outcomeMessage(outcome));
    setCreated(outcome.data);
    router.refresh();
  }

  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="space-y-1 border-b px-4 py-4 pr-14 text-left">
          <SheetTitle className="text-base">{t("po.title", { supplier: group.supplierName })}</SheetTitle>
          <SheetDescription>{t("po.promise")}</SheetDescription>
        </SheetHeader>
        {created ? (
          <div className="space-y-4 p-4">
            <Alert variant="success" className="tabular-nums">
              {t("po.created", { number: created.poNumber, total: formatMoney(created.total, created.currency, locale) })}
            </Alert>
            <div className="flex flex-wrap gap-2">
              <Button asChild className="min-h-11">
                <Link href={`/procurement?poId=${created.purchaseOrderId}`}>{t("po.openDraft")}</Link>
              </Button>
              <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
                {tCommon("close")}
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <fieldset disabled={pending} className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto p-4">
              {error ? <Alert variant="destructive">{error}</Alert> : null}
              {forecast.draftPurchaseOrderIds.length > 0 ? <Alert>{t("po.runHasDraft", { count: forecast.draftPurchaseOrderIds.length })}</Alert> : null}
              {alreadyDrafted > 0 ? <Alert>{t("po.alreadyDrafted", { count: alreadyDrafted })}</Alert> : null}
              {group.items.length > MAX_LINES ? <Alert>{t("po.capped", { shown: MAX_LINES, total: group.items.length })}</Alert> : null}
              <div className="space-y-1">
                <Label htmlFor="fc-warehouse">{t("po.warehouse")}</Label>
                <NativeSelect id="fc-warehouse" required className="min-h-11" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                  {warehouses.length === 0 ? <option value="">{t("po.noWarehouse")}</option> : null}
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.code} · {w.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <p className="text-xs text-muted-foreground">{t("po.linesHint")}</p>
              <ul className="space-y-2">
                {items.map((i) => {
                  const line = lines[i.productId];
                  return (
                    <li key={i.productId} className="space-y-2 rounded-md border p-3">
                      <div className="flex items-start justify-between gap-3 text-sm">
                        <span className="min-w-0">
                          <span className="block font-mono text-xs tabular-nums">{i.sku}</span>
                          <span className="block truncate text-muted-foreground">{i.name}</span>
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {t("po.suggested", { qty: formatNumber(i.recommendedQty, locale) })}
                        </span>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="space-y-1 text-xs text-muted-foreground">
                          {t("po.quantity")}
                          <Input inputMode="decimal" className="min-h-11 tabular-nums text-foreground" value={line.quantity} onChange={(e) => edit(i.productId, { quantity: e.target.value })} />
                        </label>
                        <label className="space-y-1 text-xs text-muted-foreground">
                          {t("po.unitPrice", { currency: group.currency })}
                          <Input
                            inputMode="decimal"
                            className="min-h-11 tabular-nums text-foreground"
                            value={line.unitPrice}
                            aria-invalid={line.unitPrice.trim() === "" && positive(line.quantity)}
                            onChange={(e) => edit(i.productId, { unitPrice: e.target.value })}
                          />
                        </label>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </fieldset>
            <div className="space-y-2 border-t p-4">
              <p className="flex justify-between text-sm">
                <span className="tabular-nums text-muted-foreground">{t("po.totalBeforeTax", { count: wanted.length })}</span>
                <span className="font-medium tabular-nums">{total === null ? "—" : formatMoney(total, group.currency, locale)}</span>
              </p>
              <Button type="submit" className="min-h-11 w-full" disabled={pending || warehouses.length === 0}>
                {pending ? t("po.creating") : t("po.create")}
              </Button>
              <p className="text-center text-xs text-muted-foreground">{t("po.free")}</p>
            </div>
          </form>
        )}
      </SheetContent>
    </Sheet>
  );
}
