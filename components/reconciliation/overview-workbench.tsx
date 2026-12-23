"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { formatMoney, formatNumber } from "@/lib/format";
import type { PayablesReport, ReceivablesReport } from "@/lib/procurement/dto";
import type { FreightReport, SettlementListItem } from "@/lib/reconciliation/dto";

export function OverviewWorkbench({
  settlements,
  freight,
  payables,
  receivables,
  canManage,
}: {
  settlements: SettlementListItem[];
  freight: FreightReport["summary"];
  payables: PayablesReport | null;
  receivables: ReceivablesReport | null;
  canManage: boolean;
}) {
  const t = useTranslations("reconciliation");
  const locale = useLocale();
  const openSettlements = settlements.filter((s) => s.status === "open").length;
  const flagged = settlements.reduce((n, s) => n + s.flaggedCount, 0);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t("overviewTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("overviewSubtitle")}</p>
      </div>
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card label={t("openSettlements")} value={formatNumber(openSettlements, locale)} />
        <Card label={t("flaggedLines")} value={formatNumber(flagged, locale)} />
        <Card label={t("freightOpen")} value={formatNumber(freight.open, locale)} />
        <Card label={t("freightDisputed")} value={formatNumber(freight.disputed, locale)} />
      </dl>
      {payables ? (
        <section className="space-y-2 rounded-lg border p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-medium">{t("payablesTitle")}</h2>
            {payables.baseCurrency ? (
              <span className="text-sm tabular-nums text-muted-foreground">
                {t("baseTotal")}: {formatMoney(payables.baseTotal, payables.baseCurrency, locale)}
              </span>
            ) : null}
          </div>
          <ul className="space-y-1 text-sm">
            {payables.summary.map((row) => (
              <li key={row.currency} className="flex justify-between gap-2 tabular-nums">
                <span>{row.currency}</span>
                <span>{formatMoney(row.totals.total, row.currency, locale)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {receivables ? (
        <section className="space-y-2 rounded-lg border p-4">
          <h2 className="text-sm font-medium">{t("receivablesTitle")}</h2>
          <ul className="space-y-1 text-sm">
            {receivables.summary.map((row) => (
              <li key={row.currency} className="flex justify-between gap-2 tabular-nums">
                <span>{row.currency}</span>
                <span>{formatMoney(row.totals.total, row.currency, locale)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="space-y-2">
        <h2 className="text-sm font-medium">{t("recentSettlements")}</h2>
        {settlements.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("emptySettlements")}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {settlements.slice(0, 5).map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                <span>
                  <span className="font-mono tabular-nums">{s.settlementRef}</span> · {s.channel}
                </span>
                <span className="flex items-center gap-2">
                  <StatusBadge tone={s.status === "reconciled" ? "success" : s.flaggedCount > 0 ? "warning" : "info"}>
                    {t(`settlementStatus.${s.status}` as "settlementStatus.open")}
                  </StatusBadge>
                  <span className="tabular-nums">{formatMoney(s.totals.expectedPayout, s.currency, locale)}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="min-h-11" asChild>
          <Link href="/reconciliation/settlements">{t("goSettlements")}</Link>
        </Button>
        <Button type="button" variant="outline" className="min-h-11" asChild>
          <Link href="/reconciliation/freight">{t("goFreight")}</Link>
        </Button>
        {canManage ? (
          <Button type="button" variant="outline" className="min-h-11" asChild>
            <Link href="/reconciliation/risk">{t("goRisk")}</Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function Card({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums tracking-tight">{value}</dd>
    </div>
  );
}