"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { formatMoney, formatNumber } from "@/lib/format";
import type { InventoryValuation, PayablesReport, ReceivablesReport } from "@/lib/procurement/dto";
import type { FreightReport, SettlementListItem } from "@/lib/reconciliation/dto";

import { AgingSection } from "./aging-section";
import { SupplierCreditsSection } from "./supplier-credits-section";
import { ValuationCard } from "./valuation-card";

export function OverviewWorkbench({
  settlements,
  open,
  valuation,
  freight,
  payables,
  receivables,
  canManage,
}: {
  settlements: SettlementListItem[];
  /** Open settlements only, so the counters are not limited to the recent list. */
  open: { rows: SettlementListItem[]; totalRows: number };
  valuation: InventoryValuation & { page: number; pageSize: number };
  freight: FreightReport["summary"];
  payables: PayablesReport | null;
  receivables: ReceivablesReport | null;
  canManage: boolean;
}) {
  const t = useTranslations("reconciliation");
  const tChannel = useTranslations("channels");
  const locale = useLocale();
  const flagged = open.rows.reduce((n, s) => n + s.flaggedCount, 0);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t("overviewTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("overviewSubtitle")}</p>
      </div>
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card label={t("openSettlements")} value={formatNumber(open.totalRows, locale)} />
        <Card label={t("flaggedLines")} value={formatNumber(flagged, locale)} />
        <Card label={t("freightOpen")} value={formatNumber(freight.open, locale)} />
        <Card label={t("freightDisputed")} value={formatNumber(freight.disputed, locale)} />
      </dl>
      <ValuationCard valuation={valuation} />
      {payables ? (
        <>
          <AgingSection
            title={t("payablesTitle")}
            summary={payables.summary}
            note={payables.baseCurrency ? `${t("baseTotal")}: ${formatMoney(payables.baseTotal, payables.baseCurrency, locale)}` : null}
          />
          <SupplierCreditsSection payables={payables} />
        </>
      ) : null}
      {receivables ? <AgingSection title={t("receivablesTitle")} summary={receivables.summary} /> : null}
      <section className="space-y-2">
        <h2 className="text-sm font-medium">{t("recentSettlements")}</h2>
        {settlements.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("emptySettlements")}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {settlements.slice(0, 5).map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                <span>
                  <span className="font-mono tabular-nums">{s.settlementRef}</span> · {tChannel.has(s.channel as "amazon") ? tChannel(s.channel as "amazon") : s.channel}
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