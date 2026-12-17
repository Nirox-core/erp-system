"use client";

import { useId } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { formatMoney } from "@/lib/format";

/**
 * Chart values arrive as NUMERIC decimal strings; they are converted to numbers only for
 * plotting/display here — no money arithmetic happens in JS.
 */
type TrendPoint = { day: string; revenue: string; orders: number };
type MixPoint = { label: string; revenue: string; orders: number };

const AXIS_TICK = { fontSize: 12, fill: "hsl(var(--muted-foreground))" } as const;

function ChartTooltip({
  active,
  label,
  value,
  orders,
  ordersLabel,
}: {
  active?: boolean;
  label: string;
  value: string;
  orders: number;
  ordersLabel: string;
}) {
  if (!active) return null;
  return (
    <div className="rounded-md border bg-popover px-3 py-2 text-xs shadow-sm">
      <p className="font-medium">{label}</p>
      <p className="tabular-nums">{value}</p>
      <p className="tabular-nums text-muted-foreground">
        {orders} {ordersLabel}
      </p>
    </div>
  );
}

export function RevenueTrendChart({
  data,
  currency,
  locale,
  timeZone,
  ordersLabel,
  ariaLabel,
}: {
  data: TrendPoint[];
  currency: string | null;
  locale: string;
  timeZone: string;
  ordersLabel: string;
  ariaLabel: string;
}) {
  const gradientId = useId().replace(/:/g, "");
  const dayFmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const points = data.map((d) => ({
    ...d,
    value: Number(d.revenue),
    // `day` is already a calendar date in the tenant time zone; render it as-is.
    label: dayFmt.format(new Date(`${d.day}T00:00:00Z`)),
  }));
  return (
    <div role="img" aria-label={ariaLabel} data-timezone={timeZone} className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="hsl(var(--tenant-accent))" stopOpacity={0.25} />
              <stop offset="100%" stopColor="hsl(var(--tenant-accent))" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="hsl(var(--border))" />
          <XAxis
            dataKey="label"
            tick={AXIS_TICK}
            tickLine={false}
            axisLine={false}
            interval="preserveStartEnd"
            minTickGap={24}
          />
          <YAxis
            tick={AXIS_TICK}
            tickLine={false}
            axisLine={false}
            width={64}
            tickFormatter={(v: number) => formatMoney(v, currency, locale, { compact: true })}
          />
          <Tooltip
            cursor={{ stroke: "hsl(var(--border))" }}
            content={({ active, payload }) => {
              const p = payload?.[0]?.payload as (typeof points)[number] | undefined;
              if (!p) return null;
              return (
                <ChartTooltip
                  active={active}
                  label={p.label}
                  value={formatMoney(p.revenue, currency, locale)}
                  orders={p.orders}
                  ordersLabel={ordersLabel}
                />
              );
            }}
          />
          <Area
            type="monotone"
            dataKey="value"
            stroke="hsl(var(--tenant-accent))"
            strokeWidth={2}
            fill={`url(#${gradientId})`}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

export function ChannelMixChart({
  data,
  currency,
  locale,
  ordersLabel,
  ariaLabel,
}: {
  data: MixPoint[];
  currency: string | null;
  locale: string;
  ordersLabel: string;
  ariaLabel: string;
}) {
  const points = data.map((d) => ({ ...d, value: Number(d.revenue) }));
  return (
    <div role="img" aria-label={ariaLabel} className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={points} layout="vertical" margin={{ top: 0, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid horizontal={false} stroke="hsl(var(--border))" />
          <XAxis
            type="number"
            tick={AXIS_TICK}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v: number) => formatMoney(v, currency, locale, { compact: true })}
          />
          <YAxis type="category" dataKey="label" tick={AXIS_TICK} tickLine={false} axisLine={false} width={104} />
          <Tooltip
            cursor={{ fill: "hsl(var(--muted))" }}
            content={({ active, payload }) => {
              const p = payload?.[0]?.payload as (typeof points)[number] | undefined;
              if (!p) return null;
              return (
                <ChartTooltip
                  active={active}
                  label={p.label}
                  value={formatMoney(p.revenue, currency, locale)}
                  orders={p.orders}
                  ordersLabel={ordersLabel}
                />
              );
            }}
          />
          <Bar dataKey="value" fill="hsl(var(--tenant-accent))" radius={[0, 4, 4, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
