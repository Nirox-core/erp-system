"use client";

import {
  flexRender, getCoreRowModel, getFilteredRowModel, getPaginationRowModel, getSortedRowModel, useReactTable, type ColumnDef, type SortingState,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronsUpDown, Loader2, Play } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { runDemandForecastAction } from "@/app/(dashboard)/ai/actions";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { AiTextIssue, ForecastRunDto, ForecastRunListItem } from "@/lib/ai/dto";
import { forecastNote, forecastSummary, type ForecastItem, type ForecastUrgency } from "@/lib/ai/forecast-core";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import { UNITS, parseUnits } from "@/lib/money/decimal";
import { cn } from "@/lib/utils";

import { AiSourceBadges, TextIssueNote } from "./ai-notes";
import { DraftPoSheet, groupBySupplier } from "./draft-po-sheet";
import { useOutcomeMessage } from "./use-ai-message";
import { useAiRequest } from "./use-ai-request";

const URGENCY_TONE = { out: "danger", critical: "danger", soon: "warning", ok: "success", idle: "neutral" } as const satisfies Record<ForecastUrgency, string>;
const URGENCY_RANK: Record<ForecastUrgency, number> = { out: 0, critical: 1, soon: 2, ok: 3, idle: 4 };
/** In a model's run, text that is word for word ours was not written by it. Simulated runs echo our text and carry their own label. */
const mixed = (run: ForecastRunDto) => run.provider !== null && !run.sandbox;
/** Sorting only; every figure on screen is the exact decimal. */
const num = (v: string | null) => (v === null ? Number.POSITIVE_INFINITY : Number(v));
const RIGHT = new Set(["available", "incoming", "inDraft", "dailyRate", "daysOfCover", "leadTimeDays", "recommendedQty"]);

export function ForecastWorkbench({
  runs, run, credits, canCreatePo, warehouses, timeZone, sandboxMode,
}: {
  runs: ForecastRunListItem[];
  run: ForecastRunDto | null;
  credits: number;
  canCreatePo: boolean;
  warehouses: WarehouseDTO[];
  timeZone: string | null;
  sandboxMode: boolean;
}) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const router = useRouter();
  const outcomeMessage = useOutcomeMessage();
  const { pending, run: request } = useAiRequest();
  const [explain, setExplain] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [issue, setIssue] = useState<{ runId: string; issue: AiTextIssue } | null>(null);
  const [supplierId, setSupplierId] = useState<string | null>(null);

  async function onRun(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    const horizonDays = Number(fd.get("horizonDays"));
    const safetyDays = Number(fd.get("safetyDays"));
    if (!Number.isInteger(horizonDays) || horizonDays < 7 || horizonDays > 180 || !Number.isInteger(safetyDays) || safetyDays < 0 || safetyDays > 60 || fd.get("safetyDays") === "") {
      return setError(t("forecast.invalidRange"));
    }
    setError(null);
    const input = { horizonDays, safetyDays, explain };
    const outcome = await request("forecast", input, (requestKey) => runDemandForecastAction({ ...input, requestKey }));
    if (!outcome) return;
    if (outcome.kind !== "ok") {
      setError(outcomeMessage(outcome));
      // A lost reply may still have produced a run: show it in the list.
      router.refresh();
      return;
    }
    setIssue({ runId: outcome.data.run.id, issue: outcome.data.textIssue });
    router.push(`/ai?run=${outcome.data.run.id}`, { scroll: false });
  }

  const grouped = useMemo(() => (run ? groupBySupplier(run) : { groups: [], unassigned: 0 }), [run]);
  const group = grouped.groups.find((g) => g.supplierId === supplierId) ?? null;
  const computed = run ? run.provider === null : false;

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{t("forecast.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("forecast.subtitle")}</p>
      </header>

      <form className="rounded-lg border p-4" onSubmit={(e) => void onRun(e)} aria-busy={pending}>
        <fieldset disabled={pending} className="grid min-w-0 gap-4 lg:grid-cols-[9rem_9rem_1fr_auto] lg:items-end">
          <div className="space-y-1">
            <Label htmlFor="fc-horizon">{t("forecast.horizon")}</Label>
            <Input id="fc-horizon" name="horizonDays" type="number" min={7} max={180} step={1} required defaultValue={30} className="min-h-11 tabular-nums" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fc-safety">{t("forecast.safety")}</Label>
            <Input id="fc-safety" name="safetyDays" type="number" min={0} max={60} step={1} required defaultValue={7} className="min-h-11 tabular-nums" />
          </div>
          <div className="space-y-1">
            <p id="fc-mode" className="text-sm font-medium">{t("forecast.mode")}</p>
            <div role="radiogroup" aria-labelledby="fc-mode" className="grid gap-2 sm:grid-cols-2">
              {([true, false] as const).map((value) => (
                <label key={String(value)} className={cn("flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm tabular-nums has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring", explain === value && "bg-muted")}>
                  <input type="radio" name="explain" className="size-4 accent-current" checked={explain === value} onChange={() => setExplain(value)} />
                  {value ? t("forecast.withAi", { credits }) : t("forecast.mathOnly", { credits: 0 })}
                </label>
              ))}
            </div>
          </div>
          <Button type="submit" className="min-h-11">
            {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Play aria-hidden="true" />}
            {pending ? t("forecast.running") : t("forecast.run")}
          </Button>
        </fieldset>
        <p className="mt-3 text-xs text-muted-foreground">
          {t("forecast.modeHint")}
          {sandboxMode && explain ? ` ${t("forecast.sandboxHint")}` : null}
        </p>
      </form>
      {error ? <Alert variant="destructive">{error}</Alert> : null}

      {!run ? (
        <div className="rounded-lg border border-dashed p-8 text-center">
          <p className="text-sm font-medium">{t("forecast.emptyTitle")}</p>
          <p className="mt-1 text-sm text-muted-foreground">{t("forecast.emptyBody")}</p>
        </div>
      ) : (
        <section aria-labelledby="fc-result" className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="fc-result" className="text-base font-semibold tabular-nums">{t("forecast.resultTitle", { days: run.horizonDays })}</h2>
                <AiSourceBadges sandbox={run.sandbox} computed={computed} />
              </div>
              <p className="text-xs tabular-nums text-muted-foreground">
                {t("forecast.resultMeta", { when: formatDateTime(run.createdAt, locale, timeZone ?? undefined), who: run.createdBy ?? "—", safety: run.safetyDays })}
              </p>
            </div>
            <div className="w-full space-y-1 sm:w-72">
              <Label htmlFor="fc-runs">{t("forecast.pastRuns")}</Label>
              <NativeSelect id="fc-runs" className="min-h-11 tabular-nums" value={run.id} disabled={pending} onChange={(e) => router.push(`/ai?run=${e.target.value}`, { scroll: false })}>
                {runs.some((r) => r.id === run.id) ? null : <option value={run.id}>{formatDateTime(run.createdAt, locale, timeZone ?? undefined)}</option>}
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {t("forecast.runOption", { when: formatDateTime(r.createdAt, locale, timeZone ?? undefined), days: r.horizonDays, count: r.skuCount })}
                  </option>
                ))}
              </NativeSelect>
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={t("forecast.statToOrder")} value={formatNumber(run.totals.toOrder, locale)} />
            <Stat label={t("forecast.statOut")} value={formatNumber(run.totals.out, locale)} />
            <Stat label={t("forecast.statCritical")} value={formatNumber(run.totals.critical, locale)} />
            <Stat label={t("forecast.statSkus")} value={formatNumber(run.totals.skus, locale)} />
          </dl>
          {run.narrative ? (
            <div className="space-y-1">
              {mixed(run) && run.narrative === forecastSummary(run.totals, run) ? <AiSourceBadges sandbox={false} computed /> : null}
              <p className="max-w-prose whitespace-pre-wrap text-sm leading-relaxed tabular-nums">{run.narrative}</p>
            </div>
          ) : null}
          <TextIssueNote issue={issue?.runId === run.id ? issue.issue : null} />

          {grouped.groups.length > 0 || grouped.unassigned > 0 || run.draftPurchaseOrderIds.length > 0 ? (
            <div className="space-y-3 rounded-lg border p-4">
              <div className="space-y-0.5">
                <h3 className="text-sm font-medium">{t("po.sectionTitle")}</h3>
                <p className="text-xs text-muted-foreground">{t("po.promise")}</p>
              </div>
              {canCreatePo && grouped.groups.length > 0 ? (
                <ul className="flex flex-wrap gap-2">
                  {grouped.groups.map((g) => (
                    <li key={g.supplierId}>
                      <Button type="button" variant="outline" className="h-auto min-h-11 max-w-full whitespace-normal text-left tabular-nums" disabled={pending} onClick={() => setSupplierId(g.supplierId)}>
                        {t("po.createFor", { supplier: g.supplierName, count: g.items.length })}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {grouped.unassigned > 0 ? (
                <p className="text-xs tabular-nums text-muted-foreground">
                  {t("po.unassigned", { count: grouped.unassigned })}{" "}
                  <Link href="/procurement/suppliers" className="inline-flex min-h-11 items-center font-medium text-foreground underline underline-offset-2">{t("po.openSuppliers")}</Link>
                </p>
              ) : null}
              {run.draftPurchaseOrderIds.length > 0 ? (
                <p className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                  {t("po.fromThisRun")}
                  {run.draftPurchaseOrderIds.map((id, i) => (
                    <Link key={id} href={`/procurement?poId=${id}`} className="inline-flex min-h-11 items-center font-medium tabular-nums text-foreground underline underline-offset-2">
                      {t("po.draftLink", { n: i + 1 })}
                    </Link>
                  ))}
                </p>
              ) : null}
            </div>
          ) : null}

          <ForecastTable key={run.id} run={run} />
        </section>
      )}

      {run && group && canCreatePo ? (
        <DraftPoSheet key={`${run.id}:${group.supplierId}`} run={run} group={group} warehouses={warehouses} onClose={() => setSupplierId(null)} />
      ) : null}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

function ForecastTable({ run }: { run: ForecastRunDto }) {
  const t = useTranslations("ai");
  const locale = useLocale();
  const [sorting, setSorting] = useState<SortingState>([]);
  const [filter, setFilter] = useState("");
  const [toOrderOnly, setToOrderOnly] = useState(false);

  const data = useMemo(() => (toOrderOnly ? run.items.filter((i) => parseUnits(i.recommendedQty) > UNITS.ZERO) : run.items), [run.items, toOrderOnly]);
  const columns = useMemo<ColumnDef<ForecastItem>[]>(() => [
    {
      id: "sku", accessorFn: (i) => `${i.sku} ${i.name}`, header: t("forecast.colSku"),
      cell: ({ row: { original: i } }) => (
        <span className="block min-w-40 max-w-56">
          <span className="block font-mono text-xs tabular-nums">{i.sku}</span>
          <span className="block truncate text-xs text-muted-foreground" title={i.name}>{i.name}</span>
        </span>
      ),
    },
    { id: "urgency", accessorFn: (i) => URGENCY_RANK[i.urgency], header: t("forecast.colUrgency"), cell: ({ row: { original: i } }) => <StatusBadge tone={URGENCY_TONE[i.urgency]}>{t(`forecast.urgency.${i.urgency}`)}</StatusBadge> },
    { id: "available", accessorFn: (i) => num(i.available), header: t("forecast.colStock"), cell: ({ row: { original: i } }) => formatNumber(i.available, locale) },
    { id: "incoming", accessorFn: (i) => num(i.incoming), header: t("forecast.colIncoming"), cell: ({ row: { original: i } }) => formatNumber(i.incoming, locale) },
    { id: "inDraft", accessorFn: (i) => num(i.inDraft), header: t("forecast.colDraft"), cell: ({ row: { original: i } }) => <span className="text-muted-foreground">{formatNumber(i.inDraft, locale)}</span> },
    { id: "dailyRate", accessorFn: (i) => num(i.dailyRate), header: t("forecast.colDaily"), cell: ({ row: { original: i } }) => formatNumber(i.dailyRate, locale) },
    { id: "daysOfCover", accessorFn: (i) => num(i.daysOfCover), header: t("forecast.colCover"), cell: ({ row: { original: i } }) => formatNumber(i.daysOfCover, locale) },
    {
      id: "leadTimeDays", accessorFn: (i) => i.leadTimeDays, header: t("forecast.colLead"),
      cell: ({ row: { original: i } }) => (
        <span className="whitespace-nowrap">
          {t("forecast.days", { count: i.leadTimeDays })}
          {i.leadTimeAssumed ? <span className="block text-xs text-muted-foreground">{t("forecast.assumed")}</span> : null}
        </span>
      ),
    },
    { id: "recommendedQty", accessorFn: (i) => num(i.recommendedQty), header: t("forecast.colSuggested"), cell: ({ row: { original: i } }) => <span className="font-semibold">{formatNumber(i.recommendedQty, locale)}</span> },
    {
      id: "supplier", accessorFn: (i) => i.supplierName ?? "", header: t("forecast.colSupplier"),
      cell: ({ row: { original: i } }) => (
        <span className="block min-w-32">
          <span className="block">{i.supplierName ?? t("forecast.noSupplier")}</span>
          {i.unitPrice !== null ? <span className="block text-xs text-muted-foreground">{t("forecast.each", { price: formatMoney(i.unitPrice, i.priceCurrency, locale) })}</span> : null}
        </span>
      ),
    },
    { id: "explanation", accessorFn: (i) => i.explanation, header: t("forecast.colWhy"), enableSorting: false, cell: ({ row: { original: i } }) => (
      <span className="block min-w-72 max-w-md space-y-1 whitespace-normal text-xs text-muted-foreground">
        {mixed(run) && i.explanation === forecastNote(i, run) ? <AiSourceBadges sandbox={false} computed /> : null}
        <span className="block">{i.explanation}</span>
      </span>
    ) },
  ], [locale, run, t]);

  const table = useReactTable({
    data, columns, state: { sorting, globalFilter: filter }, onSortingChange: setSorting, onGlobalFilterChange: setFilter, getRowId: (i) => i.productId,
    globalFilterFn: (row, _column, value: string) => `${row.original.sku} ${row.original.name} ${row.original.supplierName ?? ""}`.toLowerCase().includes(value.trim().toLowerCase()),
    getCoreRowModel: getCoreRowModel(), getSortedRowModel: getSortedRowModel(), getFilteredRowModel: getFilteredRowModel(), getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageIndex: 0, pageSize: 25 } },
  });
  const rows = table.getRowModel().rows;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-48 flex-1 space-y-1">
          <Label htmlFor="fc-search">{t("forecast.search")}</Label>
          <Input id="fc-search" value={filter} onChange={(e) => setFilter(e.target.value)} className="min-h-11" autoComplete="off" />
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" className="size-4" checked={toOrderOnly} onChange={(e) => setToOrderOnly(e.target.checked)} />
          {t("forecast.toOrderOnly")}
        </label>
      </div>
      <p className="text-xs text-muted-foreground">{t("forecast.draftNote")}</p>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((hg) => (
              <TableRow key={hg.id}>
                {hg.headers.map((h) => {
                  const sorted = h.column.getIsSorted();
                  const Icon = sorted === "asc" ? ArrowUp : sorted === "desc" ? ArrowDown : ChevronsUpDown;
                  const label = flexRender(h.column.columnDef.header, h.getContext());
                  return (
                    <TableHead key={h.id} aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined} className={cn("whitespace-nowrap", RIGHT.has(h.column.id) && "text-right")}>
                      {h.column.getCanSort() ? (
                        <button type="button" onClick={h.column.getToggleSortingHandler()} className="inline-flex min-h-11 cursor-pointer items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                          {label}
                          <Icon className="size-3" aria-hidden="true" />
                        </button>
                      ) : label}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {rows.length > 0 ? rows.map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id} className={cn("align-top tabular-nums", RIGHT.has(cell.column.id) && "text-right")}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            )) : (
              <TableRow>
                <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">{t(run.items.length === 0 ? "forecast.noSales" : "forecast.noMatches")}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      {table.getPageCount() > 1 ? (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Button type="button" variant="outline" className="min-h-11" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()}>{t("previous")}</Button>
          <span className="tabular-nums text-muted-foreground">{t("pageOf", { page: table.getState().pagination.pageIndex + 1, total: table.getPageCount() })}</span>
          <Button type="button" variant="outline" className="min-h-11" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()}>{t("next")}</Button>
        </div>
      ) : null}
    </div>
  );
}
