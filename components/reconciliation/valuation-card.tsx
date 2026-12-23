"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney, formatNumber } from "@/lib/format";
import type { InventoryValuation } from "@/lib/procurement/dto";

type Method = "wac" | "fifo";

/** Stock on hand in the base currency. Both methods come from one server read, so the toggle never refetches. */
export function ValuationCard({ valuation }: { valuation: InventoryValuation & { page: number; pageSize: number } }) {
  const t = useTranslations("reconciliation");
  const locale = useLocale();
  const router = useRouter();
  const [method, setMethod] = useState<Method>("wac");
  const money = (value: string) => formatMoney(value, valuation.currency, locale);
  const pageCount = Math.max(1, Math.ceil(valuation.totalRows / valuation.pageSize));
  const go = (page: number) => router.push(`/reconciliation?page=${page}`, { scroll: false });

  return (
    <section className="space-y-3 rounded-lg border p-4" aria-labelledby="valuation-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="valuation-title" className="text-sm font-medium">{t("valuationTitle")}</h2>
        <div className="flex gap-1" role="group" aria-label={t("valuationMethod")}>
          {(["wac", "fifo"] as const).map((m) => (
            <Button key={m} type="button" variant={method === m ? "default" : "outline"} aria-pressed={method === m} className="min-h-11" onClick={() => setMethod(m)}>
              {t(m === "wac" ? "valuationWac" : "valuationFifo")}
            </Button>
          ))}
        </div>
      </div>
      <p className="text-2xl font-semibold tabular-nums tracking-tight" data-testid="valuation-total">
        {money(method === "wac" ? valuation.wacValue : valuation.fifoValue)}
      </p>
      {valuation.uncostedSkus > 0 ? (
        <p className="text-xs text-muted-foreground">{t("uncostedSkus", { count: valuation.uncostedSkus })}</p>
      ) : null}
      {valuation.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("valuationEmpty")}</p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("sku")}</TableHead>
                <TableHead className="text-right">{t("onHand")}</TableHead>
                <TableHead className="text-right">{t("stockValue")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {valuation.rows.map((row) => (
                <TableRow key={row.productId}>
                  <TableCell className="font-mono tabular-nums">{row.sku}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(row.onHand, locale)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(method === "wac" ? row.wacValue : row.fifoValue)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {pageCount > 1 ? (
        <div className="flex items-center justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={valuation.page <= 1} onClick={() => go(valuation.page - 1)}>
            {t("prevPage")}
          </Button>
          <span className="text-sm tabular-nums">{t("pageOf", { page: valuation.page, total: pageCount })}</span>
          <Button type="button" variant="outline" className="min-h-11" disabled={valuation.page >= pageCount} onClick={() => go(valuation.page + 1)}>
            {t("nextPage")}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
