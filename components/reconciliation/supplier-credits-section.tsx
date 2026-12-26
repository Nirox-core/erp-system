"use client";

import { useLocale, useTranslations } from "next-intl";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney, formatNumber } from "@/lib/format";
import type { PayablesReport } from "@/lib/procurement/dto";

/** What suppliers owe the workspace after returns, and what is left to pay once it is taken off the open orders. */
export function SupplierCreditsSection({ payables }: { payables: PayablesReport }) {
  const t = useTranslations("reconciliation");
  const locale = useLocale();
  const { baseCurrency, supplierCredits } = payables;
  return (
    <section className="space-y-3 rounded-lg border p-4" aria-labelledby="supplier-credits">
      <div>
        <h2 id="supplier-credits" className="text-sm font-medium">{t("supplierCreditsTitle")}</h2>
        <p className="text-xs text-muted-foreground">{t("supplierCreditsHint")}</p>
      </div>
      {supplierCredits.length === 0 ? <p className="text-sm text-muted-foreground">{t("supplierCreditsEmpty")}</p> : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("supplierCol")}</TableHead>
                <TableHead>{t("currency")}</TableHead>
                <TableHead className="text-right">{t("debitNotesCol")}</TableHead>
                <TableHead className="text-right">{t("creditCol")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {supplierCredits.map((c) => (
                <TableRow key={`${c.supplierId}-${c.currency}`}>
                  <TableCell>{c.supplierName}</TableCell>
                  <TableCell className="font-mono">{c.currency}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(c.documents, locale)}</TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(c.credit, c.currency, locale)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {baseCurrency ? (
        <div className="text-sm tabular-nums sm:ml-auto sm:max-w-sm">
          <dl className="space-y-1">
          <div className="flex justify-between gap-3"><dt className="text-muted-foreground">{t("basePayables")}</dt><dd>{formatMoney(payables.baseTotal, baseCurrency, locale)}</dd></div>
          <div className="flex justify-between gap-3"><dt className="text-muted-foreground">{t("baseCredits")}</dt><dd>{formatMoney(payables.baseCreditTotal, baseCurrency, locale)}</dd></div>
          <div className="flex justify-between gap-3 border-t pt-1 font-medium"><dt>{t("baseNet")}</dt><dd>{formatMoney(payables.baseNetTotal, baseCurrency, locale)}</dd></div>
          </dl>
          {payables.baseNetTotal.startsWith("-") ? <p className="text-xs text-muted-foreground">{t("baseNetOwedToYou")}</p> : null}
        </div>
      ) : null}
    </section>
  );
}
