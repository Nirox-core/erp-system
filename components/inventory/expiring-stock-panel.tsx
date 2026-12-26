"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";

import { ExpiryBadge } from "@/components/inventory/batch-badges";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, formatNumber } from "@/lib/format";
import type { ExpiringBatchesResult } from "@/lib/inventory/dto";
import { cn } from "@/lib/utils";

type View = "expired" | "expiring_soon";

/** Batches that expired or expire soon. Quantities and dates only: no role sees a cost here. */
export function ExpiringStockPanel({
  view,
  result,
  warehouses,
  q,
  warehouseId,
}: {
  view: View;
  result: ExpiringBatchesResult;
  warehouses: { id: string; code: string; name: string }[];
  q: string;
  warehouseId: string;
}) {
  const t = useTranslations("batches");
  const tCatalog = useTranslations("catalog");
  const locale = useLocale();
  const router = useRouter();
  const day = (value: string | null) => formatDate(value, locale, "UTC");
  const href = (next: View, filters: { q: string; warehouseId: string }) => {
    const params = new URLSearchParams({ expiry: next });
    if (filters.q) params.set("q", filters.q);
    if (filters.warehouseId) params.set("warehouseId", filters.warehouseId);
    return `/inventory?${params.toString()}`;
  };
  const rows = view === "expired" ? result.expired : result.expiringSoon;
  const total = view === "expired" ? result.totals.expired : result.totals.expiringSoon;

  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <h1 className="text-base font-semibold">{t("expiringTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("expiringSubtitle", { date: day(result.today) })}</p>
      </header>

      <nav aria-label={t("expiringViews")} className="flex flex-wrap gap-2">
        {(["expiring_soon", "expired"] as const).map((v) => (
          <Link
            key={v}
            href={href(v, { q, warehouseId })}
            aria-current={v === view ? "true" : undefined}
            className={cn(
              "inline-flex min-h-11 items-center gap-2 rounded-md border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              v === view ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60"
            )}
          >
            {t(v === "expired" ? "expired" : "expiringSoon")}
            <span className="tabular-nums">{formatNumber(v === "expired" ? result.totals.expired : result.totals.expiringSoon, locale)}</span>
          </Link>
        ))}
      </nav>

      <form
        className="grid gap-3 rounded-md border p-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          router.push(href(view, { q: String(fd.get("q") ?? "").trim(), warehouseId: String(fd.get("warehouseId") ?? "") }));
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="exp-q">{t("expiringSearch")}</Label>
          <Input id="exp-q" name="q" defaultValue={q} maxLength={200} autoComplete="off" className="min-h-11 font-mono" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="exp-wh">{tCatalog("filterWarehouse")}</Label>
          <NativeSelect id="exp-wh" name="warehouseId" defaultValue={warehouseId} className="min-h-11">
            <option value="">{tCatalog("filterAny")}</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} — {w.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <Button type="submit" className="min-h-11 cursor-pointer">{tCatalog("applyFilters")}</Button>
      </form>

      {rows.length < total ? <p className="text-sm tabular-nums text-muted-foreground">{t("expiringTruncated", { shown: rows.length, total })}</p> : null}

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{tCatalog("colSku")}</TableHead>
              <TableHead>{tCatalog("colWarehouse")}</TableHead>
              <TableHead>{t("batch")}</TableHead>
              <TableHead>{t("expiryDate")}</TableHead>
              <TableHead>{t("status")}</TableHead>
              <TableHead className="text-right">{t(view === "expired" ? "onShelf" : "available")}</TableHead>
              <TableHead className="text-right">{t("reserved")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-muted-foreground">{t(view === "expired" ? "expiredEmpty" : "expiringEmpty")}</TableCell>
              </TableRow>
            ) : (
              rows.map((b) => (
                <TableRow key={b.id}>
                  <TableCell>
                    <Link href={`/catalog?productId=${b.productId}`} className="inline-flex min-h-11 items-center font-mono tabular-nums underline-offset-2 hover:underline">{b.sku}</Link>
                    <span className="block text-xs text-muted-foreground">{b.name}</span>
                  </TableCell>
                  <TableCell className="font-mono tabular-nums">{b.warehouseCode}</TableCell>
                  <TableCell className="font-mono tabular-nums">{b.batchNumber}</TableCell>
                  <TableCell className="whitespace-nowrap tabular-nums">{day(b.expiryDate)}</TableCell>
                  <TableCell><ExpiryBadge batch={b} /></TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(b.availableQty, locale)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(b.reservedQty, locale)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
