"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { useListSearch } from "@/components/search/use-list-search";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { SearchPanel } from "@/components/ui/search-panel";
import { formatDate, formatMoney } from "@/lib/format";
import type { SettlementDetail, SettlementListItem } from "@/lib/reconciliation/dto";
import type { ListPage } from "@/lib/search/page";

import { SettlementDrawer } from "./settlement-drawer";
import { SettlementImportDrawer } from "./settlement-import-drawer";

/** Column -> sort of the list. */
const SORTS = { ref: "settlementRef", period: "periodEnd", payout: "expectedPayout" };
const settlementRowId = (row: SettlementListItem) => row.id;

export function SettlementsWorkbench({
  list,
  channels,
  settlement,
  flaggedOnly,
  canManage,
  sandbox,
}: {
  list: ListPage<SettlementListItem>;
  /** Channels that have settlements. */
  channels: string[];
  settlement: SettlementDetail | null;
  flaggedOnly: boolean;
  canManage: boolean;
  sandbox: boolean;
}) {
  const t = useTranslations("reconciliation");
  const tChannel = useTranslations("channels");
  const locale = useLocale();
  const searchParams = useSearchParams();
  const [importOpen, setImportOpen] = useState(false);

  const search = useListSearch(list);
  const { patch: push } = search;
  const options = useMemo(
    () => ({ channel: channels.map((c) => ({ value: c, label: tChannel.has(c as "amazon") ? tChannel(c as "amazon") : c })) }),
    [channels, tChannel]
  );
  const columns = useMemo<ColumnDef<SettlementListItem>[]>(
    () => [
      {
        id: "ref",
        header: t("settlementRef"),
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ settlementId: row.original.id })}>
            {row.original.settlementRef}
          </button>
        ),
      },
      { id: "channel", header: t("channel"), cell: ({ row }) => (tChannel.has(row.original.channel as "amazon") ? tChannel(row.original.channel as "amazon") : row.original.channel) },
      {
        id: "period",
        header: t("period"),
        cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{formatDate(row.original.periodStart, locale, "UTC")} – {formatDate(row.original.periodEnd, locale, "UTC")}</span>,
      },
      {
        id: "status",
        header: t("statusLabel"),
        cell: ({ row }) => <StatusBadge tone={row.original.flaggedCount > 0 ? "warning" : "info"}>{t(`settlementStatus.${row.original.status}` as "settlementStatus.open")}</StatusBadge>,
      },
      { id: "payout", header: t("expectedPayout"), cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.totals.expectedPayout, row.original.currency, locale)}</span> },
      { id: "flagged", header: t("flagged"), cell: ({ row }) => <span className="tabular-nums">{row.original.flaggedCount}</span> },
    ],
    [locale, push, t, tChannel]
  );
  const table = useListTable({ list, search, options, columns, rowId: settlementRowId, sorts: SORTS });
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
      <SearchPanel search={search} options={options} label={t("settlementSearch")} />
      <ColumnsMenu table={table.table} />
      <ListTable state={table} empty={t("emptySettlements")} />
      <ListPager list={list} search={search} />
      {settlementId && settlement ? (
        <SettlementDrawer flaggedOnly={flaggedOnly} settlement={settlement} canManage={canManage} onClose={() => push({ settlementId: undefined, linePage: undefined, flaggedLines: undefined })} />
      ) : null}
      {canManage ? <SettlementImportDrawer open={importOpen} sandbox={sandbox} onClose={() => setImportOpen(false)} /> : null}
    </div>
  );
}
