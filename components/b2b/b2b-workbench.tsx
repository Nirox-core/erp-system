"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from "@tanstack/react-table";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useMemo, useState } from "react";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { formatMoney } from "@/lib/format";
import type { B2bAccountDto, InvoiceListItem } from "@/lib/orders/dto";

import { AccountDrawer } from "./account-drawer";

export function B2bWorkbench({
  rows,
  query,
  account,
  invoices,
  today,
  openNew,
  warehouses,
  canManage,
  canInvoice,
  baseCurrency,
  historySlot,
}: {
  rows: B2bAccountDto[];
  query: string;
  account: B2bAccountDto | null;
  invoices: InvoiceListItem[];
  today: string;
  openNew: boolean;
  warehouses: WarehouseDTO[];
  canManage: boolean;
  canInvoice: boolean;
  baseCurrency: string | null;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("b2b");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/b2b?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const columns = useMemo<ColumnDef<B2bAccountDto>[]>(
    () => [
      {
        id: "name",
        header: t("name"),
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer text-left hover:underline" onClick={() => push({ accountId: row.original.id, new: undefined })}>
            {row.original.name}
          </button>
        ),
      },
      { id: "tax", header: t("taxId"), cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.taxId ?? "—"}</span> },
      { id: "terms", header: t("creditTerms"), cell: ({ row }) => t(`terms.${row.original.creditTerms}` as "terms.due_on_receipt") },
      {
        id: "limit",
        header: t("creditLimit"),
        cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.creditLimit, baseCurrency, locale)}</span>,
      },
      {
        id: "balance",
        header: t("outstanding"),
        cell: ({ row }) => (
          <span className="inline-flex items-center gap-2 tabular-nums">
            {formatMoney(row.original.outstanding, baseCurrency, locale)}
            {row.original.creditWarning ? <StatusBadge tone="warning">{t("creditWarningShort")}</StatusBadge> : null}
            {row.original.creditHold ? <StatusBadge tone="danger">{t("creditHold")}</StatusBadge> : null}
          </span>
        ),
      },
    ],
    [baseCurrency, locale, push, t]
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canManage ? <Button type="button" className="min-h-11" onClick={() => push({ new: "1", accountId: undefined })}>{t("create")}</Button> : null}
      </div>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({ q: String(fd.get("q") ?? "") });
        }}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="b2b-q">{t("search")}</Label>
          <Input id="b2b-q" name="q" defaultValue={query} className="min-h-11" />
        </div>
        <Button type="submit" className="min-h-11">{t("search")}</Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="min-h-11">{t("columns")}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {table.getAllColumns().filter((column) => column.getCanHide()).map((column) => (
              <DropdownMenuItem key={column.id} onSelect={(event) => { event.preventDefault(); column.toggleVisibility(); }}>
                {String(column.columnDef.header)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </form>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => (
                  <TableHead key={header.id}>{flexRender(header.column.columnDef.header, header.getContext())}</TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow><TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">{t("empty")}</TableCell></TableRow>
            ) : table.getRowModel().rows.map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {openNew || account ? (
        <AccountDrawer
          key={account?.id ?? "new"}
          mode={account ? "edit" : "create"}
          account={account}
          invoices={invoices}
          today={today}
          warehouses={warehouses}
          canManage={canManage}
          canInvoice={canInvoice}
          baseCurrency={baseCurrency}
          historySlot={historySlot}
          onClose={() => push({ accountId: undefined, new: undefined })}
        />
      ) : null}
    </div>
  );
}
