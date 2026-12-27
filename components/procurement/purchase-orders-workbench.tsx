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
import { formatDate, formatMoney } from "@/lib/format";
import type {
  PurchaseOrderDetail,
  PurchaseOrderListItem,
  ReceivingDetail,
} from "@/lib/procurement/dto";
import type { SupplierListItem } from "@/lib/procurement/dto";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import type { ListPage } from "@/lib/search/page";

import { PoDrawer } from "./po-drawer";

/** Column -> sort of the list. */
const SORTS = { po: "poNumber", supplier: "supplierName", total: "total", expected: "expectedAt", due: "dueDate", created: "createdAt" };
const HIDDEN_COLUMNS = ["expected", "created"];
const poRowId = (row: PurchaseOrderListItem) => row.id;

export function PurchaseOrdersWorkbench({
  list,
  purchaseOrder,
  receiving,
  canManage,
  canReceive,
  canPay,
  canVoidPayment,
  suppliers,
  warehouses,
  baseCurrency,
  billScanCost,
  timeZone,
  historySlot,
}: {
  list: ListPage<PurchaseOrderListItem>;
  purchaseOrder: PurchaseOrderDetail | null;
  receiving: ReceivingDetail | null;
  canManage: boolean;
  canReceive: boolean;
  canPay: boolean;
  canVoidPayment: boolean;
  suppliers: SupplierListItem[];
  warehouses: WarehouseDTO[];
  baseCurrency: string | null;
  billScanCost: number;
  timeZone: string;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("procurement");
  const locale = useLocale();
  const searchParams = useSearchParams();
  const openNew = searchParams.get("new") === "1";

  const search = useListSearch(list);
  const { patch: push } = search;
  const options = useMemo(
    () => ({
      supplierId: suppliers.map((s) => ({ value: s.id, label: s.name })),
      warehouseId: warehouses.map((w) => ({ value: w.id, label: `${w.code} — ${w.name}` })),
    }),
    [suppliers, warehouses]
  );

  const columns = useMemo<ColumnDef<PurchaseOrderListItem>[]>(
    () => [
      {
        id: "po",
        header: t("poNumber"),
        cell: ({ row }) => {
          const r = row.original;
          return (
            <button type="button" className="min-h-11 cursor-pointer whitespace-nowrap font-mono tabular-nums hover:underline" onClick={() => push({ poId: r.id })}>
              {r.poNumber}
            </button>
          );
        },
      },
      { id: "supplier", header: t("supplier"), cell: ({ row }) => row.original.supplierName },
      {
        id: "status",
        header: t("statusLabel"),
        cell: ({ row }) => <StatusBadge tone="info">{t(`poStatus.${row.original.status}` as "poStatus.sent")}</StatusBadge>,
      },
      { id: "total", header: t("total"), cell: ({ row }) => {
        const r = row.original;
        return <span className="tabular-nums">{formatMoney(r.total, r.currency, locale)}</span>;
      }},
      { id: "balance", header: t("balanceDue"), cell: ({ row }) => {
        const r = row.original;
        return <span className="tabular-nums">{formatMoney(r.balanceDue, r.currency, locale)}</span>;
      }},
      { id: "wh", header: t("warehouse"), cell: ({ row }) => row.original.warehouseCode ?? "—" },
      {
        id: "due",
        header: t("dueDate"),
        cell: ({ row }) => (
          <time className="tabular-nums" dateTime={row.original.dueDate ?? undefined}>
            {formatDate(row.original.dueDate, locale, "UTC")}
          </time>
        ),
      },
      { id: "expected", header: t("expectedAt"), cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.expectedAt ?? undefined}>{formatDate(row.original.expectedAt, locale, "UTC")}</time> },
      { id: "created", header: t("created"), cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.createdAt}>{formatDate(row.original.createdAt, locale, timeZone)}</time> },
    ],
    [locale, push, t, timeZone]
  );

  const table = useListTable({ list, search, options, columns, rowId: poRowId, sorts: SORTS, hidden: HIDDEN_COLUMNS });

  const drawerId = searchParams.get("poId");
  const showPo = openNew || drawerId || purchaseOrder;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("poTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("poSubtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11" onClick={() => push({ new: "1", poId: undefined })}>
            {t("createPo")}
          </Button>
        ) : null}
      </div>
      <SearchPanel search={search} options={options} label={t("search")} placeholder={t("poSearchHint")} />
      <ColumnsMenu table={table.table} />
      <ListTable state={table} empty={t("emptyPos")} />
      <ListPager list={list} search={search} />
      {showPo ? (
        <PoDrawer
          mode={openNew ? "create" : "edit"}
          po={purchaseOrder}
          receiving={receiving}
          suppliers={suppliers}
          warehouses={warehouses}
          baseCurrency={baseCurrency}
          billScanCost={billScanCost}
          canManage={canManage}
          canReceive={canReceive}
          canPay={canPay}
          canVoidPayment={canVoidPayment}
          historySlot={historySlot}
          onClose={() => push({ poId: undefined, new: undefined })}
        />
      ) : null}
    </div>
  );
}
