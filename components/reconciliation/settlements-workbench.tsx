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
import { formatDate, formatMoney } from "@/lib/format";
import type { SettlementDetail, SettlementListItem } from "@/lib/reconciliation/dto";
import { SETTLEMENT_STATUSES } from "@/lib/reconciliation/schemas";

import { SettlementDrawer } from "./settlement-drawer";
import { SettlementImportDrawer } from "./settlement-import-drawer";

export function SettlementsWorkbench({
  rows,
  totalRows,
  filters,
  settlement,
  flaggedOnly,
  canManage,
  sandbox,
}: {
  rows: SettlementListItem[];
  totalRows: number;
  filters: { status?: string; channel?: string; page: number; pageSize: number };
  settlement: SettlementDetail | null;
  flaggedOnly: boolean;
  canManage: boolean;
  sandbox: boolean;
}) {
  const t = useTranslations("reconciliation");
  const tChannel = useTranslations("channels");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [importOpen, setImportOpen] = useState(false);

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/reconciliation/settlements?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const pageCount = Math.max(1, Math.ceil(totalRows / filters.pageSize));
  const from = totalRows === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const to = Math.min(filters.page * filters.pageSize, totalRows);
  const settlementId = searchParams.get("settlementId");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("settlementsTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("settlementsSubtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11" onClick={() => setImportOpen(true)}>
            {t("importSettlement")}
          </Button>
        ) : null}
      </div>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({ status: String(fd.get("status") ?? "") || undefined, channel: String(fd.get("channel") ?? "") || undefined, page: "1" });
        }}
      >
        <div className="space-y-1">
          <Label htmlFor="stl-status">{t("statusLabel")}</Label>
          <NativeSelect id="stl-status" name="status" key={filters.status ?? ""} defaultValue={filters.status ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {SETTLEMENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`settlementStatus.${s}` as "settlementStatus.open")}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="stl-channel">{t("channel")}</Label>
          <Input id="stl-channel" name="channel" key={filters.channel ?? ""} defaultValue={filters.channel ?? ""} className="min-h-11" placeholder={t("channelHint")} />
        </div>
        <Button type="submit" variant="outline" className="min-h-11">
          {t("applyFilters")}
        </Button>
      </form>
      <TableWrap>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("settlementRef")}</TableHead>
              <TableHead>{t("channel")}</TableHead>
              <TableHead>{t("period")}</TableHead>
              <TableHead>{t("statusLabel")}</TableHead>
              <TableHead className="text-right">{t("expectedPayout")}</TableHead>
              <TableHead className="text-right">{t("flagged")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length ? (
              rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ settlementId: row.id })}>
                      {row.settlementRef}
                    </button>
                  </TableCell>
                  <TableCell>{tChannel.has(row.channel as "amazon") ? tChannel(row.channel as "amazon") : row.channel}</TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">
                    {formatDate(row.periodStart, locale)} – {formatDate(row.periodEnd, locale)}
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={row.flaggedCount > 0 ? "warning" : "info"}>{t(`settlementStatus.${row.status}` as "settlementStatus.open")}</StatusBadge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{formatMoney(row.totals.expectedPayout, row.currency, locale)}</TableCell>
                  <TableCell className="text-right tabular-nums">{row.flaggedCount}</TableCell>
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={6} className="h-24 text-center text-muted-foreground">
                  {t("emptySettlements")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableWrap>
      <Pager from={from} to={to} total={totalRows} page={filters.page} pageCount={pageCount} onPrev={() => push({ page: String(filters.page - 1) })} onNext={() => push({ page: String(filters.page + 1) })} t={t} />
      {settlementId && settlement ? (
        <SettlementDrawer flaggedOnly={flaggedOnly} settlement={settlement} canManage={canManage} onClose={() => push({ settlementId: undefined, linePage: undefined, flagged: undefined })} />
      ) : null}
      {canManage ? <SettlementImportDrawer open={importOpen} sandbox={sandbox} onClose={() => setImportOpen(false)} /> : null}
    </div>
  );
}

function TableWrap({ children }: { children: React.ReactNode }) {
  return <div className="overflow-x-auto rounded-md border">{children}</div>;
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