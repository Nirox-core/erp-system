"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useMemo } from "react";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import type {
  PurchaseOrderDetail,
  PurchaseOrderListItem,
  ReceivingDetail,
  ReceivingListItem,
} from "@/lib/procurement/dto";
import { PO_STATUSES } from "@/lib/procurement/schemas";
import type { SupplierListItem } from "@/lib/procurement/dto";
import type { WarehouseDTO } from "@/lib/catalog/dto";

import { PoDrawer } from "./po-drawer";
import { ReceivingDrawer } from "./receiving-drawer";

export function PurchaseOrdersWorkbench({
  costBlind,
  rows,
  totalRows,
  filters,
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
  historySlot,
}: {
  costBlind: boolean;
  rows: PurchaseOrderListItem[] | ReceivingListItem[];
  totalRows: number;
  filters: { q?: string; status?: string; page: number; pageSize: number };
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
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("procurement");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const openNew = searchParams.get("new") === "1";

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/procurement?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const columns = useMemo<ColumnDef<PurchaseOrderListItem | ReceivingListItem>[]>(() => {
    if (costBlind) {
      return [
        {
          id: "po",
          header: t("poNumber"),
          cell: ({ row }) => {
            const r = row.original as ReceivingListItem;
            return (
              <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ poId: r.id })}>
                {r.poNumber}
              </button>
            );
          },
        },
        { id: "supplier", header: t("supplier"), cell: ({ row }) => (row.original as ReceivingListItem).supplierName },
        {
          id: "status",
          header: t("statusLabel"),
          cell: ({ row }) => <StatusBadge tone="info">{t(`poStatus.${(row.original as ReceivingListItem).status}` as "poStatus.sent")}</StatusBadge>,
        },
        { id: "wh", header: t("warehouse"), cell: ({ row }) => (row.original as ReceivingListItem).warehouseCode ?? "—" },
        { id: "lines", header: t("lines"), cell: ({ row }) => <span className="tabular-nums">{(row.original as ReceivingListItem).lineCount}</span> },
        {
          id: "units",
          header: t("unitsProgress"),
          cell: ({ row }) => {
            const r = row.original as ReceivingListItem;
            return (
              <span className="tabular-nums">
                {formatNumber(r.unitsReceived, locale)} / {formatNumber(r.unitsOrdered, locale)}
              </span>
            );
          },
        },
        {
          id: "expected",
          header: t("expectedAt"),
          cell: ({ row }) => (
            <time className="tabular-nums" dateTime={(row.original as ReceivingListItem).expectedAt ?? undefined}>
              {formatDate((row.original as ReceivingListItem).expectedAt, locale)}
            </time>
          ),
        },
      ];
    }
    return [
      {
        id: "po",
        header: t("poNumber"),
        cell: ({ row }) => {
          const r = row.original as PurchaseOrderListItem;
          return (
            <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ poId: r.id })}>
              {r.poNumber}
            </button>
          );
        },
      },
      { id: "supplier", header: t("supplier"), cell: ({ row }) => (row.original as PurchaseOrderListItem).supplierName },
      {
        id: "status",
        header: t("statusLabel"),
        cell: ({ row }) => <StatusBadge tone="info">{t(`poStatus.${(row.original as PurchaseOrderListItem).status}` as "poStatus.sent")}</StatusBadge>,
      },
      { id: "total", header: t("total"), cell: ({ row }) => {
        const r = row.original as PurchaseOrderListItem;
        return <span className="tabular-nums">{formatMoney(r.total, r.currency, locale)}</span>;
      }},
      { id: "balance", header: t("balanceDue"), cell: ({ row }) => {
        const r = row.original as PurchaseOrderListItem;
        return <span className="tabular-nums">{formatMoney(r.balanceDue, r.currency, locale)}</span>;
      }},
      { id: "wh", header: t("warehouse"), cell: ({ row }) => (row.original as PurchaseOrderListItem).warehouseCode ?? "—" },
      {
        id: "due",
        header: t("dueDate"),
        cell: ({ row }) => (
          <time className="tabular-nums" dateTime={(row.original as PurchaseOrderListItem).dueDate ?? undefined}>
            {formatDate((row.original as PurchaseOrderListItem).dueDate, locale)}
          </time>
        ),
      },
    ];
  }, [costBlind, locale, push, t]);

  const table = useReactTable({ data: rows, columns, getCoreRowModel: getCoreRowModel(), getRowId: (r) => r.id });

  const pageCount = Math.max(1, Math.ceil(totalRows / filters.pageSize));
  const from = totalRows === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const to = Math.min(filters.page * filters.pageSize, totalRows);

  const drawerId = searchParams.get("poId");
  const showReceiving = costBlind && (drawerId || receiving);
  const showPo = !costBlind && (openNew || drawerId || purchaseOrder);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{costBlind ? t("receivingTitle") : t("poTitle")}</h1>
          <p className="text-sm text-muted-foreground">{costBlind ? t("receivingSubtitle") : t("poSubtitle")}</p>
        </div>
        {canManage && !costBlind ? (
          <Button type="button" className="min-h-11" onClick={() => push({ new: "1", poId: undefined })}>
            {t("createPo")}
          </Button>
        ) : null}
      </div>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({ q: String(fd.get("q") ?? "") || undefined, status: String(fd.get("status") ?? "") || undefined, page: "1" });
        }}
      >
        <div className="min-w-[12rem] flex-1 space-y-1">
          <Label htmlFor="po-q">{t("search")}</Label>
          <Input id="po-q" name="q" key={filters.q ?? ""} defaultValue={filters.q ?? ""} className="min-h-11" autoComplete="off" placeholder={t("poSearchHint")} />
        </div>
        {!costBlind ? (
          <div className="space-y-1">
            <Label htmlFor="po-status">{t("statusLabel")}</Label>
            <NativeSelect id="po-status" name="status" key={filters.status ?? ""} defaultValue={filters.status ?? ""} className="min-h-11">
              <option value="">{t("filterAny")}</option>
              {PO_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t(`poStatus.${s}` as "poStatus.draft")}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <Button type="submit" variant="outline" className="min-h-11">
          {t("applyFilters")}
        </Button>
      </form>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((hg) => (
              <TableRow key={hg.id}>
                {hg.headers.map((h) => (
                  <TableHead key={h.id}>{flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">
                  {t("emptyPos")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <ListPager from={from} to={to} total={totalRows} page={filters.page} pageCount={pageCount} onPrev={() => push({ page: String(filters.page - 1) })} onNext={() => push({ page: String(filters.page + 1) })} t={t} />
      {showReceiving ? (
        <ReceivingDrawer key={receiving?.id} detail={receiving} canReceive={canReceive} warehouses={warehouses} onClose={() => push({ poId: undefined })} />
      ) : null}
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

function ListPager({
  from,
  to,
  total,
  page,
  pageCount,
  onPrev,
  onNext,
  t,
}: {
  from: number;
  to: number;
  total: number;
  page: number;
  pageCount: number;
  onPrev: () => void;
  onNext: () => void;
  t: ReturnType<typeof useTranslations<"procurement">>;
}) {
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