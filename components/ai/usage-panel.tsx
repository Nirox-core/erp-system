"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { AiStatus, AiTextIssue, AiUsageOverview } from "@/lib/ai/dto";
import type { AiTierStatus } from "@/lib/ai/provider";
import { formatDateTime, formatNumber } from "@/lib/format";
import { cn } from "@/lib/utils";

import { CreditBalance } from "./credit-balance";
import { useAiMessage, useAiReason } from "./use-ai-message";

const UsageChart = dynamic(() => import("./usage-chart"), { ssr: false, loading: () => <Skeleton className="h-52 w-full" /> });
const FEATURES = ["copilot", "digest", "forecast", "listing_optimizer", "bill_ocr"] as const;
const RETENTION_NOTES = ["sandbox_local", "anthropic_retention_required", "anthropic_account_terms", "gemini_account_terms", "openai_account_terms"] as const;
const STATUS_TONE = { settled: "success", refunded: "neutral", reserved: "info" } as const;

function useFeatureName() {
  const t = useTranslations("ai");
  return (feature: string) => {
    const known = FEATURES.find((f) => f === feature);
    return known ? t(`feature.${known}`) : feature;
  };
}

export function UsagePanel({
  days, today, overview, issue, status, timeZone, canManageBilling,
}: {
  days: number;
  /** UTC date from the server, so the chart renders the same days in every browser. */
  today: string;
  overview: AiUsageOverview | null;
  issue: AiTextIssue;
  status: AiStatus;
  timeZone: string | null;
  canManageBilling: boolean;
}) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const message = useAiMessage();
  const featureName = useFeatureName();
  const n = (v: number) => formatNumber(v, locale);
  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight">{t("usage.title")}</h1>
          <p className="text-sm text-muted-foreground">{t("usage.subtitle")}</p>
        </div>
        {canManageBilling ? (
          <Button asChild variant="outline" className="min-h-11">
            <Link href="/settings/billing">{t("copilot.openBilling")}</Link>
          </Button>
        ) : null}
      </header>

      {!status.enabled ? <Alert>{t("problem.featureOff")}</Alert> : null}
      {issue ? <Alert>{message(issue)}</Alert> : null}
      {overview ? (
        <section aria-labelledby="ai-balance" className="space-y-3 rounded-lg border p-4">
          <h2 id="ai-balance" className="text-sm font-medium">{t("usage.thisMonth")}</h2>
          <CreditBalance balance={overview.balance} />
        </section>
      ) : null}

      <section aria-labelledby="ai-routing" className="space-y-3">
        <div className="space-y-0.5">
          <h2 id="ai-routing" className="text-sm font-medium">{t("provider.title")}</h2>
          <p className="text-xs text-muted-foreground">{t("provider.subtitle")}</p>
        </div>
        <ul className="grid gap-3 lg:grid-cols-2">
          {status.routing.map((r) => (
            <TierCard key={r.tier} route={r} />
          ))}
        </ul>
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs tabular-nums text-muted-foreground">
          {FEATURES.map((f) => (
            <div key={f} className="flex gap-1.5">
              <dt>{t(`feature.${f}`)}</dt>
              <dd className="font-medium text-foreground">{t("usage.creditCount", { count: status.costs[f] ?? 0, formatted: n(status.costs[f] ?? 0) })}</dd>
            </div>
          ))}
        </dl>
      </section>

      {overview ? (
        <>
          <nav aria-label={t("usage.range")} className="inline-flex rounded-md border p-0.5">
            {[7, 30, 90].map((d) => (
              <Link
                key={d}
                href={`/ai/usage?days=${d}`}
                scroll={false}
                aria-current={d === days ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-11 items-center rounded px-3 text-sm font-medium tabular-nums focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  d === days ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {t("usage.lastDays", { days: d })}
              </Link>
            ))}
          </nav>
          <div className="grid gap-4 lg:grid-cols-2">
            <section aria-labelledby="ai-by-day" className="min-w-0 space-y-3 rounded-lg border p-4">
              <h2 id="ai-by-day" className="text-sm font-medium">{t("usage.byDay")}</h2>
              <UsageChart days={days} today={today} byDay={overview.byDay} />
            </section>
            <section aria-labelledby="ai-by-feature" className="min-w-0 space-y-3 rounded-lg border p-4">
              <h2 id="ai-by-feature" className="text-sm font-medium">{t("usage.byFeature")}</h2>
              {overview.byFeature.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("usage.none")}</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("usage.feature")}</TableHead>
                      <TableHead className="text-right">{t("usage.requests")}</TableHead>
                      <TableHead className="text-right">{t("usage.credits")}</TableHead>
                      <TableHead className="text-right">{t("usage.refunded")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {overview.byFeature.map((f) => (
                      <TableRow key={f.feature}>
                        <TableCell>{featureName(f.feature)}</TableCell>
                        <TableCell className="text-right tabular-nums">{n(f.requests)}</TableCell>
                        <TableCell className="text-right tabular-nums">{n(f.credits)}</TableCell>
                        <TableCell className="text-right tabular-nums">{n(f.refunded)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </section>
          </div>
          <RecentLog rows={overview.recent} timeZone={timeZone} />
        </>
      ) : null}
    </div>
  );
}

function TierCard({ route }: { route: AiTierStatus }) {
  const t = useTranslations("ai");
  const message = useAiMessage();
  const note = RETENTION_NOTES.find((k) => k === route.retention?.noteKey);
  return (
    <li className="space-y-2 rounded-lg border p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{t(`provider.tier.${route.tier}`)}</h3>
        <StatusBadge tone={!route.ready ? "warning" : route.sandbox ? "info" : "success"}>
          {t(!route.ready ? "provider.notReady" : route.sandbox ? "badge.sandbox" : "provider.live")}
        </StatusBadge>
      </div>
      {route.provider ? (
        <p className="text-muted-foreground">
          {t(`provider.name.${route.provider}`)} · <span className="break-all font-mono text-xs">{route.model}</span>
        </p>
      ) : (
        <p className="text-muted-foreground">{message({ error: "ai_live_not_enabled", detail: route.blockedBy })}</p>
      )}
      {note ? <p className="text-xs tabular-nums text-muted-foreground">{t(`provider.retention.${note}`, { days: route.retention?.minimumRetentionDays ?? 0 })}</p> : null}
    </li>
  );
}

function RecentLog({ rows, timeZone }: { rows: AiUsageOverview["recent"]; timeZone: string | null }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const reason = useAiReason();
  const featureName = useFeatureName();
  return (
    <section aria-labelledby="ai-recent" className="space-y-3">
      <div className="space-y-0.5">
        <h2 id="ai-recent" className="text-sm font-medium">{t("usage.recent")}</h2>
        <p className="text-xs text-muted-foreground">{t("usage.recentHint")}</p>
      </div>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("usage.when")}</TableHead>
              <TableHead>{t("usage.feature")}</TableHead>
              <TableHead>{t("usage.who")}</TableHead>
              <TableHead>{t("usage.model")}</TableHead>
              <TableHead>{t("usage.result")}</TableHead>
              <TableHead className="text-right">{t("usage.credits")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="whitespace-nowrap tabular-nums">{formatDateTime(r.createdAt, locale, timeZone ?? undefined)}</TableCell>
                <TableCell className="whitespace-nowrap">{featureName(r.feature)}</TableCell>
                <TableCell className="max-w-48 truncate">{r.userName ?? t("usage.system")}</TableCell>
                <TableCell>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs">{r.model ?? "—"}</span>
                    {r.sandbox ? <StatusBadge tone="info">{t("badge.sandbox")}</StatusBadge> : null}
                  </span>
                </TableCell>
                <TableCell className="min-w-44">
                  <StatusBadge tone={STATUS_TONE[r.status]}>{t(`usage.status.${r.status}`)}</StatusBadge>
                  {r.errorCode ? <span className="mt-1 block text-xs text-muted-foreground">{reason(r.errorCode)}</span> : null}
                </TableCell>
                <TableCell className="text-right tabular-nums">{formatNumber(r.creditsUsed, locale)}</TableCell>
              </TableRow>
            ))}
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">{t("usage.none")}</TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
