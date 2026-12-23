"use client";

import { useLocale, useTranslations } from "next-intl";

import { Progress } from "@/components/ui/progress";
import type { AiCreditStatus } from "@/lib/ai/dto";
import { formatDate, formatNumber } from "@/lib/format";

/** This month's credits: one bar and the figures behind it. Shared by the AI hub and the billing screen. */
export function CreditBalance({ balance }: { balance: AiCreditStatus }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const n = (v: number | null) => formatNumber(v, locale);
  const allowance = balance.monthlyLimit === null ? null : balance.monthlyLimit + balance.bonus;
  const pct = allowance === null ? null : allowance === 0 ? 100 : Math.round((balance.used / allowance) * 100);
  const summary = allowance === null ? t("usage.usedUnlimited", { used: n(balance.used) }) : t("usage.usedOf", { used: n(balance.used), total: n(allowance) });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-2xl font-semibold tabular-nums">
          {balance.unlimited || balance.remaining === null ? t("usage.unlimited") : t("usage.left", { count: balance.remaining, formatted: n(balance.remaining) })}
        </p>
        <p className="text-sm tabular-nums text-muted-foreground">{summary}</p>
      </div>
      <Progress value={pct} label={`${t("usage.credits")}: ${summary}`} />
      <dl className="flex flex-wrap gap-x-6 gap-y-1 text-xs tabular-nums text-muted-foreground">
        <Pair label={t("usage.monthly")} value={balance.monthlyLimit === null ? t("usage.unlimited") : n(balance.monthlyLimit)} />
        <Pair label={t("usage.bonus")} value={n(balance.bonus)} />
        {/* The period runs to midnight UTC on the first of the month. */}
        <Pair label={t("usage.renews")} value={formatDate(balance.periodEnd, locale, "UTC")} />
      </dl>
    </div>
  );
}

function Pair({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-1.5">
      <dt>{label}</dt>
      <dd className="font-medium text-foreground">{value}</dd>
    </div>
  );
}
