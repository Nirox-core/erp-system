"use client";

import { useLocale, useTranslations } from "next-intl";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import { formatNumber } from "@/lib/format";

const AXIS_TICK = { fontSize: 12, fill: "hsl(var(--muted-foreground))" } as const;
type Day = { day: string; credits: number; requests: number };

/** Credits per UTC day. Quiet days are drawn as zero, so gaps are visible. */
export default function UsageChart({ days, today, byDay }: { days: number; today: string; byDay: Day[] }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const known = new Map(byDay.map((d) => [d.day.slice(0, 10), d]));
  const label = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const last = Date.parse(`${today}T00:00:00Z`);
  const points = Array.from({ length: days }, (_, i) => {
    const date = new Date(last - (days - 1 - i) * 86_400_000);
    const row = known.get(date.toISOString().slice(0, 10));
    return { label: label.format(date), credits: row?.credits ?? 0, requests: row?.requests ?? 0 };
  });
  return (
    <div role="img" aria-label={t("usage.chartLabel", { days })} className="h-52 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={points} margin={{ top: 8, right: 4, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
          <XAxis dataKey="label" tick={AXIS_TICK} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} />
          <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} width={40} allowDecimals={false} />
          <Tooltip
            cursor={{ fill: "hsl(var(--muted))" }}
            content={({ active, payload }) => {
              const p = payload?.[0]?.payload as (typeof points)[number] | undefined;
              if (!active || !p) return null;
              return (
                <div className="rounded-md border bg-popover px-3 py-2 text-xs tabular-nums text-popover-foreground shadow-sm">
                  <p className="font-medium">{p.label}</p>
                  <p>{t("usage.creditCount", { count: p.credits, formatted: formatNumber(p.credits, locale) })}</p>
                  <p className="text-muted-foreground">{t("usage.requestCount", { count: p.requests, formatted: formatNumber(p.requests, locale) })}</p>
                </div>
              );
            }}
          />
          <Bar dataKey="credits" fill="hsl(var(--chart-1))" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
