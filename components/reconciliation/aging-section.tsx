"use client";

import { useLocale, useTranslations } from "next-intl";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney } from "@/lib/format";
import { AGING_BUCKETS } from "@/lib/procurement/costing";
import type { AgingSummary } from "@/lib/procurement/dto";

/** One row per document currency: balances in different currencies are never added together. */
export function AgingSection({ title, summary, note }: { title: string; summary: AgingSummary[]; note?: string | null }) {
  const t = useTranslations("reconciliation");
  const locale = useLocale();
  return (
    <section className="space-y-2 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {note ? <span className="text-sm tabular-nums text-muted-foreground">{note}</span> : null}
      </div>
      {summary.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("agingEmpty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("currency")}</TableHead>
                {AGING_BUCKETS.map((b) => (
                  <TableHead key={b} className="whitespace-nowrap text-right">{t(`aging.${b}`)}</TableHead>
                ))}
                <TableHead className="text-right">{t("agingTotal")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {summary.map((row) => (
                <TableRow key={row.currency}>
                  <TableCell className="font-mono">{row.currency}</TableCell>
                  {AGING_BUCKETS.map((b) => (
                    <TableCell key={b} className="whitespace-nowrap text-right tabular-nums">{formatMoney(row.totals[b], row.currency, locale)}</TableCell>
                  ))}
                  <TableCell className="whitespace-nowrap text-right font-medium tabular-nums">{formatMoney(row.totals.total, row.currency, locale)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
