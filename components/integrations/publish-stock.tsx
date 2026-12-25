"use client";

import { useLocale, useTranslations } from "next-intl";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { formatNumber } from "@/lib/format";
import { computePushQuantity, type StockSnapshot } from "@/lib/marketplace/stock-math";
import type { PublishStockDTO } from "@/lib/marketplace/store-dto";

const WHOLE = /^\d{1,6}$/;

/** What a channel will be sent, worked out with the same function the sync worker uses. */
export function PublishStock({
  stock,
  error,
  bufferStock,
  maxListingQty,
  isBundle,
  onAddStock,
  onRetry,
}: {
  stock: PublishStockDTO["connections"][string] | null;
  error: string | null;
  /** As typed; blank keeps the saved rule. */
  bufferStock: string;
  maxListingQty: string;
  isBundle: boolean;
  onAddStock: (() => void) | null;
  onRetry: () => void;
}) {
  const t = useTranslations("stores");
  const locale = useLocale();
  // Never old numbers after a failed reload: someone could publish from them.
  if (error) {
    return (
      <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-2">
        <span>{error}</span>
        <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>{t("stockRetry")}</Button>
      </Alert>
    );
  }
  if (!stock) return <p className="text-xs text-muted-foreground" role="status">{t("stockLoading")}</p>;

  const snapshot: StockSnapshot = stock.units === null ? { kind: "untracked" } : { kind: "simple", available: stock.units };
  const buffer = WHOLE.test(bufferStock) ? Number(bufferStock) : stock.bufferStock;
  const cap = WHOLE.test(maxListingQty) && Number(maxListingQty) > 0 ? Number(maxListingQty) : stock.maxListingQty;
  const show = (n: number | null) => (n === null ? "—" : formatNumber(String(n), locale));
  const facts: [string, string][] = [
    [t("weHave"), show(stock.units === null ? null : computePushQuantity(snapshot, 0, null))],
    [t("buffer"), show(buffer)],
    [t("willSend"), stock.syncEnabled ? show(computePushQuantity(snapshot, buffer, cap)) : t("syncOff")],
    [t("lastSent"), show(stock.lastSentQty)],
  ];
  return (
    <div className="space-y-2 rounded-md border bg-muted/30 p-3" data-testid="publish-stock">
      <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {isBundle ? (
        <p className="text-xs text-muted-foreground">{t("comboStockHint")}</p>
      ) : onAddStock && stock.units !== null ? (
        <Button type="button" variant="outline" className="min-h-11" onClick={onAddStock}>{t("addStock")}</Button>
      ) : null}
    </div>
  );
}
