"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";

import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { useListSearch } from "@/components/search/use-list-search";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { SearchPanel } from "@/components/ui/search-panel";
import { formatDate } from "@/lib/format";
import type { SupplierDetail, SupplierListItem } from "@/lib/procurement/dto";

import type { ListPage } from "@/lib/search/page";

import { SupplierDrawer } from "./supplier-drawer";

/** Column -> sort of the list. */
const SORTS = { name: "name", leadTime: "leadTimeDays" };
const HIDDEN_COLUMNS = ["leadTime"];
const supplierRowId = (row: SupplierListItem) => row.id;

export function SuppliersWorkbench({
  list,
  currencies,
  supplier,
  canManage,
  historySlot,
}: {
  list: ListPage<SupplierListItem>;
  /** Currencies the suppliers use. */
  currencies: string[];
  supplier: SupplierDetail | null;
  canManage: boolean;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("procurement");
  const locale = useLocale();
  const searchParams = useSearchParams();
  const openNew = searchParams.get("new") === "1";

  const search = useListSearch(list);
  const { patch: push } = search;
  const options = useMemo(() => ({ currency: currencies.map((c) => ({ value: c, label: c })) }), [currencies]);

  const columns = useMemo<ColumnDef<SupplierListItem>[]>(
    () => [
      {
        id: "name",
        header: t("supplierName"),
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer text-left hover:underline" onClick={() => push({ supplierId: row.original.id, new: undefined })}>
            {row.original.name}
          </button>
        ),
      },
      { id: "currency", header: t("currency"), cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.currency}</span> },
      { id: "terms", header: t("paymentTerms"), cell: ({ row }) => <span className="tabular-nums">{t("termsDays", { days: row.original.paymentTermsDays })}</span> },
      { id: "leadTime", header: t("leadTime"), cell: ({ row }) => <span className="tabular-nums">{t("termsDays", { days: row.original.leadTimeDays })}</span> },
      { id: "skus", header: t("linkedSkus"), cell: ({ row }) => <span className="tabular-nums">{row.original.productCount}</span> },
      {
        id: "open",
        header: t("openPos"),
        cell: ({ row }) =>
          row.original.openPurchaseOrders > 0 ? (
            <StatusBadge tone="info"><span className="tabular-nums">{row.original.openPurchaseOrders}</span></StatusBadge>
          ) : (
            <span className="tabular-nums text-muted-foreground">0</span>
          ),
      },
      {
        id: "updated",
        header: t("updated"),
        cell: ({ row }) => <time className="tabular-nums text-muted-foreground" dateTime={row.original.updatedAt}>{formatDate(row.original.updatedAt, locale)}</time>,
      },
    ],
    [locale, push, t]
  );

  const table = useListTable({ list, search, options, columns, rowId: supplierRowId, sorts: SORTS, hidden: HIDDEN_COLUMNS });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("suppliersTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("suppliersSubtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11" onClick={() => push({ new: "1", supplierId: undefined })}>
            {t("addSupplier")}
          </Button>
        ) : null}
      </div>
      <SearchPanel search={search} options={options} label={t("search")} placeholder={t("supplierSearchHint")} />
      <ColumnsMenu table={table.table} />
      <ListTable state={table} empty={t("emptySuppliers")} />
      <ListPager list={list} search={search} />
      {openNew || supplier ? (
        <SupplierDrawer
          mode={openNew ? "create" : "edit"}
          supplier={supplier}
          canManage={canManage}
          historySlot={historySlot}
          onClose={() => push({ supplierId: undefined, new: undefined })}
        />
      ) : null}
    </div>
  );
}