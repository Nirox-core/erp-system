"use client";

import { useLocale, useTranslations } from "next-intl";

import { formatMoney, formatNumber } from "@/lib/format";
import type { PlatformKpis, PlatformUsage } from "@/lib/platform/dto";

export function AdminOverview({ kpis, usage }: { kpis: PlatformKpis; usage: PlatformUsage }) {
  const t = useTranslations("admin");
  const locale = useLocale();

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t("overviewTitle")}</h2>
        <p className="text-sm text-muted-foreground">{t("overviewSubtitle")}</p>
      </div>
      <section className="space-y-3">
        <h3 className="text-sm font-medium">{t("revenueByCurrency")}</h3>
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {kpis.revenue.map((row) => (
            <li key={row.currency} className="rounded-lg border p-4">
              <p className="text-xs text-muted-foreground">{row.currency}</p>
              <p className="mt-1 text-lg font-semibold tabular-nums">{formatMoney(row.mrr, row.currency, locale)} MRR</p>
              <p className="text-sm tabular-nums text-muted-foreground">{formatMoney(row.arr, row.currency, locale)} ARR · {formatNumber(row.tenants, locale)} {t("tenantsShort")}</p>
            </li>
          ))}
        </ul>
      </section>
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t("tenantsActive")} value={formatNumber(kpis.tenants.active, locale)} />
        <Stat label={t("tenantsTrialing")} value={formatNumber(kpis.tenants.trialing, locale)} />
        <Stat label={t("tenantsSuspended")} value={formatNumber(kpis.tenants.suspended, locale)} />
        <Stat label={t("failures24h")} value={formatNumber(kpis.failures24h.syncJobs + kpis.failures24h.webhooks + kpis.failures24h.notifications, locale)} />
      </dl>
      <section className="rounded-lg border p-4">
        <h3 className="text-sm font-medium">{t("usagePeriod")}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{usage.periodStart}</p>
        <dl className="mt-3 grid grid-cols-2 gap-2 text-sm tabular-nums sm:grid-cols-3">
          <UsageStat label={t("meteredMessages")} value={formatNumber(usage.totals.messages, locale)} />
          <UsageStat label={t("whatsapp")} value={formatNumber(usage.totals.whatsapp, locale)} />
          <UsageStat label={t("aiCredits")} value={formatNumber(usage.totals.aiCredits, locale)} />
        </dl>
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function UsageStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}