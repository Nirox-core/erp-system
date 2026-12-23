"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useState } from "react";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney } from "@/lib/format";
import type { FreightReport, FreightRow } from "@/lib/reconciliation/dto";
import { COD_STATUSES, FREIGHT_STATUSES } from "@/lib/reconciliation/schemas";

import { FreightDrawer } from "./freight-drawer";
import { FreightImportDrawer } from "./freight-import-drawer";

export function FreightWorkbench({
  report,
  filters,
  selected,
  canManage,
  sandbox,
}: {
  report: FreightReport;
  filters: { q?: string; status?: string; cod?: string; overchargedOnly?: boolean; page: number; pageSize: number };
  selected: FreightRow | null;
  canManage: boolean;
  sandbox: boolean;
}) {
  const t = useTranslations("reconciliation");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [importOpen, setImportOpen] = useState(false);
  const { page } = report;
  const pageCount = Math.max(1, Math.ceil(page.totalRows / filters.pageSize));
  const from = page.totalRows === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const to = Math.min(filters.page * filters.pageSize, page.totalRows);

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/reconciliation/freight?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const freightId = searchParams.get("freightId");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("freightTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("freightSubtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11" onClick={() => setImportOpen(true)}>
            {t("importFreight")}
          </Button>
        ) : null}
      </div>
      <dl className="grid gap-3 sm:grid-cols-3">
        <SummaryCard label={t("freightOpen")} value={String(report.summary.open)} />
        <SummaryCard label={t("freightDisputed")} value={String(report.summary.disputed)} />
        <SummaryCard
          label={t("overcharged")}
          value={report.summary.byCurrency.map((c) => formatMoney(c.overcharged, c.currency, locale)).join(" · ") || "0"}
        />
      </dl>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({
            q: String(fd.get("q") ?? "") || undefined,
            status: String(fd.get("status") ?? "") || undefined,
            cod: String(fd.get("cod") ?? "") || undefined,
            overchargedOnly: fd.get("overchargedOnly") === "1" ? "1" : undefined,
            page: "1",
          });
        }}
      >
        <div className="min-w-[10rem] flex-1 space-y-1">
          <Label htmlFor="fr-q">{t("search")}</Label>
          <Input id="fr-q" name="q" key={filters.q ?? ""} defaultValue={filters.q ?? ""} className="min-h-11" placeholder={t("freightSearchHint")} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="fr-status">{t("statusLabel")}</Label>
          <NativeSelect id="fr-status" name="status" key={filters.status ?? ""} defaultValue={filters.status ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {FREIGHT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`freightStatus.${s}` as "freightStatus.open")}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="fr-cod">{t("codFilterLabel")}</Label>
          <NativeSelect id="fr-cod" name="cod" key={filters.cod ?? ""} defaultValue={filters.cod ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {COD_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`codStatus.${s}` as "codStatus.pending")}
              </option>
            ))}
          </NativeSelect>
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" name="overchargedOnly" value="1" defaultChecked={filters.overchargedOnly} className="size-4" />
          {t("overchargedOnly")}
        </label>
        <Button type="submit" variant="outline" className="min-h-11">
          {t("applyFilters")}
        </Button>
      </form>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("awb")}</TableHead>
              <TableHead>{t("orderId")}</TableHead>
              <TableHead>{t("statusLabel")}</TableHead>
              <TableHead className="text-right">{t("variance")}</TableHead>
              <TableHead>{t("codFilterLabel")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {page.rows.length ? (
              page.rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ freightId: row.id })}>
                      {row.awb ?? row.id.slice(0, 8)}
                    </button>
                  </TableCell>
                  <TableCell className="font-mono tabular-nums">{row.orderNumber ?? "—"}</TableCell>
                  <TableCell>
                    <StatusBadge tone={row.status === "disputed" ? "warning" : "info"}>{t(`freightStatus.${row.status}` as "freightStatus.open")}</StatusBadge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {row.variance && row.currency ? formatMoney(row.variance, row.currency, locale) : "—"}
                  </TableCell>
                  <TableCell>{t(`codStatus.${row.codRemittanceStatus}` as "codStatus.pending")}</TableCell>
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={5} className="h-24 text-center text-muted-foreground">
                  {t("emptyFreight")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <Pager from={from} to={to} total={page.totalRows} page={filters.page} pageCount={pageCount} onPrev={() => push({ page: String(filters.page - 1) })} onNext={() => push({ page: String(filters.page + 1) })} t={t} />
      {freightId && selected ? <FreightDrawer row={selected} canManage={canManage} onClose={() => push({ freightId: undefined })} /> : null}
      {canManage ? <FreightImportDrawer open={importOpen} sandbox={sandbox} onClose={() => setImportOpen(false)} /> : null}
    </div>
  );
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 font-medium tabular-nums">{value}</p>
    </div>
  );
}

function Pager({ from, to, total, page, pageCount, onPrev, onNext, t }: { from: number; to: number; total: number; page: number; pageCount: number; onPrev: () => void; onNext: () => void; t: ReturnType<typeof useTranslations<"reconciliation">> }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
      <p>{t("resultCount", { from, to, total })}</p>
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={page <= 1} onClick={onPrev}>
          {t("prevPage")}
        </Button>
        <span className="inline-flex min-h-11 items-center tabular-nums">{t("pageOf", { page, total: pageCount })}</span>
        <Button type="button" variant="outline" className="min-h-11" disabled={page >= pageCount} onClick={onNext}>
          {t("nextPage")}
        </Button>
      </div>
    </div>
  );
}