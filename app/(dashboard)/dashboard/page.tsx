import { ArrowDownRight, ArrowUpRight, Download } from "lucide-react";
import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";
import { Suspense } from "react";

import { DigestPanel } from "@/components/ai/digest-panel";
import { ChannelMixChart, RevenueTrendChart } from "@/components/dashboard/charts";
import { orderStatusTone, StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getLatestAiDigest } from "@/lib/ai/queries";
import { AI_CREDIT_COST } from "@/lib/ai/runtime";
import { requirePagePermission } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { getDashboardData } from "@/lib/dashboard/queries";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import { channelKey, orderStatusKey } from "@/lib/i18n-keys";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function Delta({ pct, label, none }: { pct: string | null; label: (delta: string) => string; none: string }) {
  if (pct === null) return <p className="text-xs text-muted-foreground">{none}</p>;
  const negative = pct.startsWith("-");
  const Icon = negative ? ArrowDownRight : ArrowUpRight;
  return (
    <p
      className={cn(
        "flex items-center gap-1 text-xs tabular-nums",
        negative ? "text-red-700 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"
      )}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      {label(negative ? pct : `+${pct}`)}
    </p>
  );
}

function Kpi({ label, value, children }: { label: string; value: string; children?: React.ReactNode }) {
  return (
    <Card className="shadow-none">
      <CardHeader className="space-y-1 p-4 pb-2">
        <CardDescription className="text-xs font-medium uppercase tracking-wide">{label}</CardDescription>
        <p className="text-kpi font-semibold tabular-nums" data-kpi>{value}</p>
      </CardHeader>
      {children ? <CardContent className="p-4 pt-0">{children}</CardContent> : null}
    </Card>
  );
}

/** Rendered only for roles with ai.insights; getLatestAiDigest checks the role again in Postgres. */
async function DigestWidget({ timeZone }: { timeZone: string }) {
  let digest: Awaited<ReturnType<typeof getLatestAiDigest>>;
  try {
    digest = await getLatestAiDigest("daily");
  } catch (err) {
    // The rest of the dashboard does not depend on it.
    console.error("[dashboard] AI digest could not be read", err);
    return <Alert variant="destructive">{(await getTranslations("ai"))("digest.unavailable")}</Alert>;
  }
  return <DigestPanel kind="daily" digest={digest} cost={AI_CREDIT_COST.digest} timeZone={timeZone} variant="widget" />;
}

export default async function DashboardPage() {
  const session = await requirePagePermission("dashboard.view", "/dashboard");
  const showFinancials = can(session.role, "dashboard.financials");
  const [data, locale, t, tStatus, tChannels] = await Promise.all([
    getDashboardData(showFinancials),
    getLocale(),
    getTranslations("dashboard"),
    getTranslations("orderStatus"),
    getTranslations("channels"),
  ]);
  const { kpis } = data;
  const vs = (delta: string) => t("vsPrevious", { delta });

  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="text-page-title font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle", { timezone: data.timezone })}</p>
        </div>
        {can(session.role, "dashboard.export") ? (
          <Button asChild variant="outline" className="min-h-11 sm:min-h-9">
            <a href="/dashboard/export" download>
              <Download className="size-4" aria-hidden="true" />
              {t("exportCsv")}
            </a>
          </Button>
        ) : null}
      </header>

      {data.taxSetupNeeded && can(session.role, "settings.view") ? (
        <Alert className="flex flex-wrap items-center justify-between gap-3 border-amber-600/40">
          <div className="space-y-0.5">
            <p className="font-medium">{t("taxSetupTitle")}</p>
            <p className="text-muted-foreground">{t("taxSetupBody")}</p>
          </div>
          <Button asChild variant="outline" className="min-h-11">
            <Link href="/settings/tax">{t("taxSetupCta")}</Link>
          </Button>
        </Alert>
      ) : null}

      {!showFinancials ? <Alert>{t("financialsHidden")}</Alert> : null}

      <section aria-label={t("title")} className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {showFinancials ? (
          <>
            <Kpi label={t("revenue")} value={formatMoney(kpis.revenue, kpis.currency, locale)}>
              <Delta pct={kpis.revenueDeltaPct} label={vs} none={t("noComparison")} />
            </Kpi>
            <Kpi label={t("aov")} value={formatMoney(kpis.aov, kpis.currency, locale)} />
          </>
        ) : (
          <>
            <Kpi label={t("activeChannels")} value={formatNumber(data.activeChannels, locale)} />
            <Kpi label={t("lowStock")} value={formatNumber(data.lowStock.length, locale)} />
          </>
        )}
        <Kpi label={t("orders")} value={formatNumber(kpis.orders, locale)}>
          <Delta pct={kpis.ordersDeltaPct} label={vs} none={t("noComparison")} />
        </Kpi>
        <Kpi label={t("rtoRate")} value={`${formatNumber(kpis.rtoRatePct, locale)}%`} />
      </section>

      {can(session.role, "ai.insights") ? (
        <Suspense fallback={<Skeleton className="h-56 w-full" />}>
          <DigestWidget timeZone={data.timezone} />
        </Suspense>
      ) : null}

      {showFinancials && kpis.otherCurrencyOrders > 0 ? (
        <p className="text-xs text-muted-foreground">{t("otherCurrency", { count: kpis.otherCurrencyOrders })}</p>
      ) : null}

      {showFinancials ? (
        <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <Card className="min-w-0 shadow-none lg:col-span-2">
            <CardHeader className="p-4">
              <CardTitle className="text-sm">{t("revenueTrend")}</CardTitle>
              <CardDescription>{t("revenueTrendHint")}</CardDescription>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              {data.daily.some((d) => d.orders > 0) ? (
                <RevenueTrendChart
                  data={data.daily}
                  currency={kpis.currency}
                  locale={locale}
                  timeZone={data.timezone}
                  ordersLabel={t("orders")}
                  ariaLabel={t("chartLabel", { metric: t("revenueTrend") })}
                />
              ) : (
                <p className="py-16 text-center text-sm text-muted-foreground">{t("chartEmpty")}</p>
              )}
            </CardContent>
          </Card>
          <Card className="min-w-0 shadow-none">
            <CardHeader className="p-4">
              <CardTitle className="text-sm">{t("channelMix")}</CardTitle>
              <CardDescription>{t("channelMixHint")}</CardDescription>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              {data.channels.length > 0 ? (
                <ChannelMixChart
                  data={data.channels.map((c) => ({ ...c, label: tChannels(channelKey(c.channel)) }))}
                  currency={kpis.currency}
                  locale={locale}
                  ordersLabel={t("orders")}
                  ariaLabel={t("chartLabel", { metric: t("channelMix") })}
                />
              ) : (
                <p className="py-16 text-center text-sm text-muted-foreground">{t("chartEmpty")}</p>
              )}
            </CardContent>
          </Card>
        </section>
      ) : null}

      <section className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {showFinancials ? (
          <Card className="min-w-0 shadow-none lg:col-span-2">
            <CardHeader className="p-4">
              <CardTitle className="text-sm">{t("recentOrders")}</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {data.recentOrders.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">{t("noOrders")}</p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t("orderId")}</TableHead>
                        <TableHead>{t("channel")}</TableHead>
                        <TableHead>{t("status")}</TableHead>
                        <TableHead className="text-right">{t("total")}</TableHead>
                        <TableHead className="hidden md:table-cell">{t("placed")}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.recentOrders.map((o) => (
                        <TableRow key={o.id}>
                          <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums">
                            {o.externalOrderId ?? o.id.slice(0, 8)}
                          </TableCell>
                          <TableCell className="whitespace-nowrap">{tChannels(channelKey(o.channel))}</TableCell>
                          <TableCell>
                            <StatusBadge tone={orderStatusTone(o.status)}>{tStatus(orderStatusKey(o.status))}</StatusBadge>
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-right tabular-nums">
                            {formatMoney(o.grandTotal, o.currency, locale)}
                          </TableCell>
                          <TableCell className="hidden whitespace-nowrap text-muted-foreground tabular-nums md:table-cell">
                            {formatDateTime(o.createdAt, locale, data.timezone)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        ) : null}

        <div className={cn("min-w-0 space-y-4", !showFinancials && "lg:col-span-3 lg:grid lg:grid-cols-2 lg:gap-4 lg:space-y-0")}>
          <Card className="shadow-none">
            <CardHeader className="p-4">
              <CardTitle className="text-sm">{t("lowStockTitle")}</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {data.lowStock.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">{t("allStocked")}</p>
              ) : (
                <ul className="divide-y">
                  {data.lowStock.map((item) => (
                    <li key={item.sku} className="flex items-center justify-between gap-3 px-4 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-sm">{item.name}</p>
                        <p className="font-mono text-xs text-muted-foreground tabular-nums">{item.sku}</p>
                      </div>
                      <div className="shrink-0 text-right text-xs tabular-nums">
                        <p className="font-medium text-amber-800 dark:text-amber-300">
                          {t("onHand")}: {formatNumber(item.onHand, locale)}
                        </p>
                        <p className="text-muted-foreground">
                          {t("reorderPoint")}: {formatNumber(item.reorderPoint, locale)}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
          <Card className="shadow-none">
            <CardHeader className="p-4">
              <CardTitle className="text-sm">{t("ordersByStatus")}</CardTitle>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              {data.statusCounts.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("noOrders")}</p>
              ) : (
                <ul className="space-y-2">
                  {data.statusCounts.map((s) => (
                    <li key={s.status} className="flex items-center justify-between gap-3">
                      <StatusBadge tone={orderStatusTone(s.status)}>{tStatus(orderStatusKey(s.status))}</StatusBadge>
                      <span className="text-sm tabular-nums">{formatNumber(s.orders, locale)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </div>
      </section>
    </div>
  );
}
