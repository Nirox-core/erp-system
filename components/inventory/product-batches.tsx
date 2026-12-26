"use client";

import { useLocale, useTranslations } from "next-intl";

import { ExpiryBadge } from "@/components/inventory/batch-badges";
import { useProductBatches } from "@/components/inventory/batch-fields";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate, formatNumber } from "@/lib/format";

/** Every batch of one product that still has units, first expiry first (product drawer, Inventory tab). */
export function ProductBatches({ productId, version }: { productId: string; version: string }) {
  const t = useTranslations("batches");
  const locale = useLocale();
  const { loading, data, error } = useProductBatches(productId, undefined, false, version);
  const day = (value: string | null) => formatDate(value, locale, "UTC");

  return (
    <section aria-labelledby="pd-batches" aria-busy={loading} className="space-y-2 border-t pt-3">
      <h3 id="pd-batches" className="text-sm font-medium">{t("title")}</h3>
      <p className="text-xs text-muted-foreground">{t("sectionHint")}</p>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {loading ? <Skeleton className="h-24 w-full" /> : null}
      {data && data.batches.length === 0 ? <p className="text-sm text-muted-foreground">{t("empty")}</p> : null}
      {data && data.batches.length > 0 ? (
        <ul className="divide-y rounded-md border">
          {data.batches.map((b) => (
            <li key={b.id} className="space-y-2 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-mono font-medium tabular-nums">{b.batchNumber}</span>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">{b.warehouseCode}</span>
                <ExpiryBadge batch={b} />
                {b.fefoRank === 1 ? <StatusBadge tone="info">{t("shipsFirst")}</StatusBadge> : null}
              </div>
              <p className="text-xs tabular-nums text-muted-foreground">
                {t("expires", { date: day(b.expiryDate) })}
                {b.mfgDate ? ` · ${t("made", { date: day(b.mfgDate) })}` : ""}
              </p>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs sm:grid-cols-4">
                {(
                  [
                    [b.status === "expired" ? "onShelf" : "available", b.availableQty],
                    ["reserved", b.reservedQty],
                    ["damaged", b.damagedQty],
                    ["inTransit", b.inTransitQty],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="flex justify-between gap-2 sm:block">
                    <dt className="text-muted-foreground">{t(label)}</dt>
                    <dd className="font-medium tabular-nums">{formatNumber(value, locale)}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
