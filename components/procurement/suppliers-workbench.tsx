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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate } from "@/lib/format";
import type { SupplierDetail, SupplierListItem } from "@/lib/procurement/dto";

import { SupplierDrawer } from "./supplier-drawer";

export function SuppliersWorkbench({
  rows,
  totalRows,
  filters,
  supplier,
  canManage,
  historySlot,
}: {
  rows: SupplierListItem[];
  totalRows: number;
  filters: { q?: string; page: number; pageSize: number };
  supplier: SupplierDetail | null;
  canManage: boolean;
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
      router.push(`/procurement/suppliers?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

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
      { id: "skus", header: t("linkedSkus"), cell: ({ row }) => <span className="tabular-nums">{row.original.productCount}</span> },
      {
        id: "open",
        header: t("openPos"),
        cell: ({ row }) =>
          row.original.openPurchaseOrders > 0 ? (
            <StatusBadge tone="info">{row.original.openPurchaseOrders}</StatusBadge>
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

  const table = useReactTable({ data: rows, columns, getCoreRowModel: getCoreRowModel(), getRowId: (r) => r.id });

  const pageCount = Math.max(1, Math.ceil(totalRows / filters.pageSize));
  const from = totalRows === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const to = Math.min(filters.page * filters.pageSize, totalRows);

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
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({ q: String(fd.get("q") ?? "") || undefined, page: "1" });
        }}
      >
        <div className="min-w-[12rem] flex-1 space-y-1">
          <Label htmlFor="supplier-q">{t("search")}</Label>
          <Input id="supplier-q" name="q" key={filters.q ?? ""} defaultValue={filters.q ?? ""} className="min-h-11" autoComplete="off" placeholder={t("supplierSearchHint")} />
        </div>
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
                  {t("emptySuppliers")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
        <p>{t("resultCount", { from, to, total: totalRows })}</p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={filters.page <= 1} onClick={() => push({ page: String(filters.page - 1) })}>
            {t("prevPage")}
          </Button>
          <span className="inline-flex min-h-11 items-center tabular-nums">{t("pageOf", { page: filters.page, total: pageCount })}</span>
          <Button type="button" variant="outline" className="min-h-11" disabled={filters.page >= pageCount} onClick={() => push({ page: String(filters.page + 1) })}>
            {t("nextPage")}
          </Button>
        </div>
      </div>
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