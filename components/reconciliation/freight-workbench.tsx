"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { useListSearch } from "@/components/search/use-list-search";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { SearchPanel } from "@/components/ui/search-panel";
import { formatMoney } from "@/lib/format";
import type { FreightRow, FreightSummary } from "@/lib/reconciliation/dto";
import type { ListPage } from "@/lib/search/page";

import { FreightDrawer } from "./freight-drawer";
import { FreightImportDrawer } from "./freight-import-drawer";

/** Column -> sort of the list. */
const SORTS = { awb: "awb", billed: "billedAmount", variance: "variance" };
const HIDDEN_COLUMNS = ["billed"];
const freightRowId = (row: FreightRow) => row.id;

export function FreightWorkbench({
  list,
  summary,
  selected,
  canManage,
  sandbox,
}: {
  list: ListPage<FreightRow>;
  /** Of the whole workspace, whatever the list is filtered by. */
  summary: FreightSummary;
  selected: FreightRow | null;
  canManage: boolean;
  sandbox: boolean;
}) {
  const t = useTranslations("reconciliation");
  const locale = useLocale();
  const [importOpen, setImportOpen] = useState(false);
  const search = useListSearch(list);
  const { patch: push } = search;
  const columns = useMemo<ColumnDef<FreightRow>[]>(
    () => [
      {
        id: "awb",
        header: t("awb"),
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ freightId: row.original.id })}>
            {row.original.awb ?? row.original.id.slice(0, 8)}
          </button>
        ),
      },
      { id: "order", header: t("orderId"), cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.orderNumber ?? "—"}</span> },
      {
        id: "status",
        header: t("statusLabel"),
        cell: ({ row }) => <StatusBadge tone={row.original.status === "disputed" ? "warning" : "info"}>{t(`freightStatus.${row.original.status}` as "freightStatus.open")}</StatusBadge>,
      },
      { id: "billed", header: t("billed"), cell: ({ row }) => <Money amount={row.original.billedAmount} currency={row.original.currency} /> },
      { id: "variance", header: t("variance"), cell: ({ row }) => <Money amount={row.original.variance} currency={row.original.currency} /> },
      { id: "cod", header: t("codFilterLabel"), cell: ({ row }) => t(`codStatus.${row.original.codRemittanceStatus}` as "codStatus.pending") },
    ],
    [push, t]
  );
  const table = useListTable({ list, search, columns, rowId: freightRowId, sorts: SORTS, hidden: HIDDEN_COLUMNS });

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
        <SummaryCard label={t("freightOpen")} value={String(summary.open)} />
        <SummaryCard label={t("freightDisputed")} value={String(summary.disputed)} />
        <SummaryCard
          label={t("overcharged")}
          value={summary.byCurrency.map((c) => formatMoney(c.overcharged, c.currency, locale)).join(" · ") || "0"}
        />
      </dl>
      <SearchPanel search={search} label={t("search")} placeholder={t("freightSearchHint")} />
      <ColumnsMenu table={table.table} />
      <ListTable state={table} empty={t("emptyFreight")} />
      <ListPager list={list} search={search} />
      {selected ? <FreightDrawer row={selected} canManage={canManage} onClose={() => push({ freightId: undefined })} /> : null}
      {canManage ? <FreightImportDrawer open={importOpen} sandbox={sandbox} onClose={() => setImportOpen(false)} /> : null}
    </div>
  );
}

function Money({ amount, currency }: { amount: string | null; currency: string | null }) {
  const locale = useLocale();
  return <span className="tabular-nums">{amount && currency ? formatMoney(amount, currency, locale) : "—"}</span>;
}

function SummaryCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 font-medium tabular-nums">{value}</p>
    </div>
  );
}
