"use client";

import { useLocale, useTranslations } from "next-intl";
import { useId, useMemo } from "react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

import type { AiChart } from "@/lib/ai/contracts";
import { columnLabel, roundDecimal, type AiCell, type AiResult } from "@/lib/ai/result";
import { formatNumber } from "@/lib/format";

/**
 * Draws a Copilot result. The server already checked that the chart fits the columns; here the values become
 * numbers for plotting only, and labels print the exact decimals. The data table beside it is the text version.
 */
const color = (i: number) => `hsl(var(--chart-${(i % 8) + 1}))`;
const AXIS_TICK = { fontSize: 12, fill: "hsl(var(--muted-foreground))" } as const;
const GRID = "hsl(var(--border))";
const MAX_BARS = 20;
/** One hue per slice, never repeated; more parts than hues read better as bars. */
const MAX_SLICES = 8;
/** Series whose largest values differ by more than this get their own axis in their own chart. */
const SCALE_GAP = 10;

type SeriesKey = `s${number}`;
type Point = { label: string; exact: AiCell[]; fill?: string } & { [k: SeriesKey]: number | null };
type Series = { key: SeriesKey; index: number; name: string };

const plot = (cell: AiCell): number | null => {
  if (cell === null || typeof cell === "boolean") return null;
  const n = Number(cell);
  return Number.isFinite(n) ? n : null;
};

export default function AiResultChart({ result, chart }: { result: AiResult; chart: AiChart }) {
  const t = useTranslations("ai");
  const locale = useLocale();

  const model = useMemo(() => {
    const at = result.columns.findIndex((c) => c.name === chart.x);
    const xType = result.columns[at]?.type;
    const columns = chart.series.map((name) => result.columns.findIndex((c) => c.name === name)).filter((i) => i >= 0);
    if (at < 0 || columns.length === 0) return null;
    const day = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "2-digit", timeZone: "UTC" });
    const label = (cell: AiCell) => {
      if (cell === null) return "—";
      if (xType !== "date") return String(cell);
      const date = new Date(`${String(cell).slice(0, 10)}T00:00:00Z`);
      return Number.isNaN(date.getTime()) ? String(cell) : day.format(date);
    };
    const time = xType === "date";
    // The query puts the most important row first; a time axis needs calendar order instead.
    const rows = time ? [...result.rows].sort((a, b) => String(a[at]).localeCompare(String(b[at]))) : result.rows;
    const wantsPie = chart.type === "pie" && rows.length <= MAX_SLICES && rows.some((r) => (plot(r[columns[0]]) ?? 0) > 0);
    const kind: AiChart["type"] = chart.type === "pie" ? (wantsPie ? "pie" : "bar") : chart.type;
    const shown = kind === "bar" ? (time ? rows.slice(-MAX_BARS) : rows.slice(0, MAX_BARS)) : rows;
    const points = shown.map((r, i): Point => {
      const point: Point = { label: label(r[at]), exact: columns.map((c) => r[c]) };
      columns.forEach((c, s) => {
        point[`s${s}`] = plot(r[c]);
      });
      if (kind === "pie") point.fill = color(i);
      return point;
    });
    const series = columns.map((c, i): Series => ({ key: `s${i}`, index: i, name: columnLabel(result.columns[c].name) }));
    const peaks = series.map((s) => Math.max(...points.map((p) => Math.abs(p[s.key] ?? 0)))).filter((v) => v > 0);
    const split = series.length > 1 && peaks.length > 1 && Math.max(...peaks) / Math.min(...peaks) > SCALE_GAP;
    return { kind, time, points, hidden: rows.length - shown.length, total: rows.length, groups: split ? series.map((s) => [s]) : [series] };
  }, [chart, locale, result]);

  const kind = model?.kind;
  if (!model || !kind || kind === "table") return null;
  return (
    <figure className="space-y-3" aria-label={t("chart.label", { metric: chart.series.map(columnLabel).join(", ") })}>
      {model.groups.map((series) => (
        <div key={series.map((s) => s.key).join()} className="space-y-2">
          <p className="text-xs font-medium capitalize text-muted-foreground">{series.map((s) => s.name).join(" · ")}</p>
          {kind === "pie" ? (
            <PieView points={model.points} name={series[0].name} />
          ) : (
            <CartesianView kind={kind} time={model.time} points={model.points} series={series} />
          )}
          {series.length > 1 ? (
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {series.map((s) => (
                <li key={s.key} className="inline-flex items-center gap-1.5 capitalize">
                  <span className="size-2.5 rounded-sm" style={{ backgroundColor: color(s.index) }} aria-hidden="true" />
                  {s.name}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
      {model.hidden > 0 ? (
        <figcaption className="text-xs tabular-nums text-muted-foreground">{t("chart.capped", { shown: model.points.length, total: model.total })}</figcaption>
      ) : null}
    </figure>
  );
}

function PointTooltip({ point, series }: { point: Point; series: Series[] }) {
  const locale = useLocale();
  return (
    <div className="max-w-64 rounded-md border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-sm">
      <p className="truncate font-medium">{point.label}</p>
      {series.map((s) => {
        const cell = point.exact[s.index];
        return (
          <p key={s.key} className="flex items-center gap-1.5 tabular-nums">
            <span className="size-2 shrink-0 rounded-sm" style={{ backgroundColor: point.fill ?? color(s.index) }} aria-hidden="true" />
            <span className="capitalize text-muted-foreground">{s.name}</span>
            <span className="ml-auto pl-3">{cell === null ? "—" : formatNumber(roundDecimal(String(cell), 2), locale)}</span>
          </p>
        );
      })}
    </div>
  );
}

function CartesianView({ kind, time, points, series }: { kind: "bar" | "line" | "area"; time: boolean; points: Point[]; series: Series[] }) {
  const locale = useLocale();
  const gradient = useId().replace(/:/g, "");
  const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const tick = (v: number) => compact.format(v);
  const tooltip = (
    <Tooltip
      cursor={kind === "bar" ? { fill: "hsl(var(--muted))" } : { stroke: GRID }}
      content={({ active, payload }) => {
        const point = payload?.[0]?.payload as Point | undefined;
        return active && point ? <PointTooltip point={point} series={series} /> : null;
      }}
    />
  );

  if (kind === "bar" && !time) {
    // Names are long, so categories run down the side.
    return (
      <div style={{ height: points.length * (14 + series.length * 14) + 36 }} className="w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={points} layout="vertical" margin={{ top: 0, right: 12, bottom: 0, left: 0 }} barGap={2}>
            <CartesianGrid horizontal={false} stroke={GRID} />
            <XAxis type="number" tick={AXIS_TICK} tickLine={false} axisLine={false} tickFormatter={tick} />
            <YAxis
              type="category" dataKey="label" tick={AXIS_TICK} tickLine={false} axisLine={false} width={112} interval={0}
              tickFormatter={(v: string) => (v.length > 15 ? `${v.slice(0, 14)}…` : v)}
            />
            {tooltip}
            {series.map((s) => (
              <Bar key={s.key} dataKey={s.key} name={s.name} fill={color(s.index)} radius={[0, 4, 4, 0]} maxBarSize={18} isAnimationActive={false} />
            ))}
          </BarChart>
        </ResponsiveContainer>
      </div>
    );
  }

  const axes = (
    <>
      <CartesianGrid vertical={false} stroke={GRID} />
      <XAxis dataKey="label" tick={AXIS_TICK} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} />
      <YAxis tick={AXIS_TICK} tickLine={false} axisLine={false} width={52} tickFormatter={tick} />
      {tooltip}
    </>
  );
  const margin = { top: 8, right: 12, bottom: 0, left: 0 };
  return (
    <div className="h-56 w-full">
      <ResponsiveContainer width="100%" height="100%">
        {kind === "bar" ? (
          <BarChart data={points} margin={margin} barGap={2}>
            {axes}
            {series.map((s) => (
              <Bar key={s.key} dataKey={s.key} name={s.name} fill={color(s.index)} radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
            ))}
          </BarChart>
        ) : kind === "line" ? (
          <LineChart data={points} margin={margin}>
            {axes}
            {series.map((s) => (
              <Line key={s.key} type="monotone" dataKey={s.key} name={s.name} stroke={color(s.index)} strokeWidth={2} dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />
            ))}
          </LineChart>
        ) : (
          <AreaChart data={points} margin={margin}>
            <defs>
              {series.map((s) => (
                <linearGradient key={s.key} id={`${gradient}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={color(s.index)} stopOpacity={0.22} />
                  <stop offset="100%" stopColor={color(s.index)} stopOpacity={0} />
                </linearGradient>
              ))}
            </defs>
            {axes}
            {series.map((s) => (
              <Area key={s.key} type="monotone" dataKey={s.key} name={s.name} stroke={color(s.index)} strokeWidth={2} fill={`url(#${gradient}-${s.key})`} isAnimationActive={false} />
            ))}
          </AreaChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}

function PieView({ points, name }: { points: Point[]; name: string }) {
  const locale = useLocale();
  return (
    <div className="grid items-center gap-4 sm:grid-cols-[11rem_1fr]">
      <div className="mx-auto size-44">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Tooltip
              content={({ active, payload }) => {
                const point = payload?.[0]?.payload as Point | undefined;
                return active && point ? <PointTooltip point={point} series={[{ key: "s0", index: 0, name }]} /> : null;
              }}
            />
            <Pie data={points} dataKey="s0" nameKey="label" innerRadius="58%" outerRadius="100%" stroke="hsl(var(--background))" strokeWidth={2} isAnimationActive={false} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className="space-y-1 text-xs">
        {points.map((p, i) => (
          <li key={`${p.label}-${i}`} className="flex items-center gap-2">
            <span className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: p.fill }} aria-hidden="true" />
            <span className="min-w-0 truncate">{p.label}</span>
            <span className="ml-auto tabular-nums">{p.exact[0] === null ? "—" : formatNumber(roundDecimal(String(p.exact[0]), 2), locale)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
