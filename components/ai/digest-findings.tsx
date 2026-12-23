"use client";

import { ArrowRight, CircleAlert, Info, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { DigestFinding, DigestFindingItem, DigestSummary } from "@/lib/ai/digest-text";
import { formatMoney, formatNumber } from "@/lib/format";

import { safeAppPath } from "./safe-app-path";

const SEVERITY = {
  critical: { tone: "danger", icon: CircleAlert },
  warning: { tone: "warning", icon: TriangleAlert },
  info: { tone: "info", icon: Info },
} as const;

export function DigestFindings({ summary, itemLimit }: { summary: DigestSummary; itemLimit: number }) {
  const t = useTranslations("ai");
  if (summary.findings.length === 0) return <p className="text-sm text-muted-foreground">{t("digest.nothingFound")}</p>;
  return (
    <ul className="grid gap-3 lg:grid-cols-2">
      {summary.findings.map((f) => (
        <Finding key={f.type} finding={f} currency={summary.currency} itemLimit={itemLimit} />
      ))}
    </ul>
  );
}

function Finding({ finding, currency, itemLimit }: { finding: DigestFinding; currency: string; itemLimit: number }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const { tone, icon: Icon } = SEVERITY[finding.severity];
  const href = safeAppPath(finding.link);
  const items = (finding.items ?? []).slice(0, itemLimit);
  const value = (item: DigestFindingItem) =>
    item.value === null ? "—" : finding.type === "rto_spike" ? `${formatNumber(item.value, locale)}%` : formatMoney(item.value, item.currency ?? finding.currency ?? currency, locale);
  return (
    <li className="flex min-w-0 flex-col gap-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <StatusBadge tone={tone} className="gap-1">
          <Icon className="size-3" aria-hidden="true" />
          {t(`digest.severity.${finding.severity}`)}
        </StatusBadge>
        <StatusBadge tone="neutral">{t(`digest.category.${finding.type}`)}</StatusBadge>
      </div>
      <div className="space-y-0.5">
        <p className="text-sm font-medium tabular-nums">{t(`digest.headline.${finding.type}`, { count: Number(finding.count), days: finding.days ?? 0 })}</p>
        {finding.total ? <p className="text-sm tabular-nums text-muted-foreground">{t("digest.total", { amount: formatMoney(finding.total, finding.currency ?? currency, locale) })}</p> : null}
      </div>
      {items.length > 0 ? (
        <ul className="divide-y border-y text-sm">
          {items.map((item, i) => {
            const link = safeAppPath(item.link);
            const name = typeof item.name === "string" ? item.name : null;
            return (
              <li key={`${item.label}-${i}`} className="flex min-h-11 items-center justify-between gap-3">
                <span className="min-w-0">
                  {link ? (
                    <Link href={link} className="flex min-h-11 items-center font-mono text-xs tabular-nums underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                      <span className="truncate">{item.label}</span>
                    </Link>
                  ) : (
                    <span className="block truncate font-mono text-xs tabular-nums">{item.label}</span>
                  )}
                  {name ? <span className="block truncate text-xs text-muted-foreground">{name}</span> : null}
                </span>
                <span className="shrink-0 tabular-nums">{value(item)}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {href ? (
        <Link
          href={href}
          className="mt-auto inline-flex min-h-11 items-center gap-1 self-start rounded-md text-sm font-medium underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {t(`digest.open.${finding.type}`)}
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      ) : null}
    </li>
  );
}
