"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from "@tanstack/react-table";
import { ArrowRightLeft, Download, SlidersHorizontal } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useMemo, useState } from "react";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ComboBadge } from "@/components/catalog/combo-badge";
import type { ProductDTO, StockLevelDTO, StockLevelListResult, WarehouseDTO } from "@/lib/catalog/dto";
import type { StockLevelFilters } from "@/lib/catalog/schemas";
import { formatNumber } from "@/lib/format";

import { LocationsPanel } from "./locations-panel";
import { ReorderSheet } from "./reorder-sheet";
import { ReturnSheet } from "./return-sheet";
import { StockAdjustSheet } from "./stock-adjust-sheet";
import { TransferBatches, TransferSheet } from "./transfer-sheet";

type UsageHint = { used: number; limit: number | null } | null;

export function StockWorkbench({
  list,
  virtualCombos,
  warehouses,
  filters,
  canAdjust,
  canManageLocations,
  canReorder,
  canExport,
  warehouseUsage,
  inTransitTransfers,
  binsByWarehouse,
}: {
  list: StockLevelListResult;
  /** Virtual combo SKUs (no stock_balances rows) with buildable availability totals. */
  virtualCombos: ProductDTO[];
  warehouses: WarehouseDTO[];
  filters: StockLevelFilters;
  canAdjust: boolean;
  canManageLocations: boolean;
  canReorder: boolean;
  canExport: boolean;
  warehouseUsage: UsageHint;
  inTransitTransfers: Awaited<ReturnType<typeof import("@/lib/catalog/queries").listTransfers>>;
  binsByWarehouse: Record<string, import("@/lib/catalog/dto").BinDTO[]>;
}) {
  const t = useTranslations("catalog");
  const tBatches = useTranslations("batches");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [adjustTarget, setAdjustTarget] = useState<StockLevelDTO | null>(null);
  const [returnTarget, setReturnTarget] = useState<StockLevelDTO | null>(null);
  const [reorderTarget, setReorderTarget] = useState<StockLevelDTO | null>(null);
  const [transferSeed, setTransferSeed] = useState<StockLevelDTO | null>(null);
  const [receiveTransfer, setReceiveTransfer] = useState<
    (typeof inTransitTransfers)[number] | null
  >(null);

  const pushFilters = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === "") next.delete(k);
        else next.set(k, v);
      }
      router.push(`/inventory?${next.toString()}`);
    },
    [router, searchParams]
  );

  // Most shops never track expiry: they don't need the column.
  const showExpired = list.rows.some((r) => r.trackExpiry || Number(r.expired) > 0);
  const columns = useMemo<ColumnDef<StockLevelDTO>[]>(
    () => [
      {
        accessorKey: "sku",
        header: t("colSku"),
        cell: ({ row }) => (
          <span className="flex flex-col items-start gap-1">
            <span className="font-mono text-sm tabular-nums">{row.original.sku}</span>
            {row.original.trackExpiry ? <StatusBadge tone="info">{tBatches("tracked")}</StatusBadge> : null}
          </span>
        ),
      },
      { accessorKey: "name", header: t("colName") },
      {
        accessorKey: "warehouseCode",
        header: t("colWarehouse"),
        cell: ({ row }) => (
          <span>
            <span className="font-mono tabular-nums">{row.original.warehouseCode}</span>
            {row.original.isRetailStore ? (
              <StatusBadge tone="neutral" className="ml-1">
                {t("retailStore")}
              </StatusBadge>
            ) : null}
          </span>
        ),
      },
      {
        accessorKey: "available",
        header: t("bucketAvailable"),
        cell: ({ row }) => (
          <span className="tabular-nums">{formatNumber(row.original.available, locale)}</span>
        ),
      },
      ...(showExpired ? [{
        accessorKey: "expired",
        header: tBatches("expired"),
        // On the shelf but not sellable: never part of "Available".
        cell: ({ row }) =>
          Number(row.original.expired) > 0 ? (
            <StatusBadge tone="danger" className="tabular-nums">{formatNumber(row.original.expired, locale)}</StatusBadge>
          ) : (
            <span className="tabular-nums text-muted-foreground">{row.original.trackExpiry ? formatNumber(row.original.expired, locale) : "—"}</span>
          ),
      } satisfies ColumnDef<StockLevelDTO>] : []),
      {
        accessorKey: "reserved",
        header: t("bucketReserved"),
        cell: ({ row }) => <span className="tabular-nums">{formatNumber(row.original.reserved, locale)}</span>,
      },
      {
        accessorKey: "damaged",
        header: t("bucketDamaged"),
        cell: ({ row }) => <span className="tabular-nums">{formatNumber(row.original.damaged, locale)}</span>,
      },
      {
        accessorKey: "inTransit",
        header: t("bucketInTransit"),
        cell: ({ row }) => <span className="tabular-nums">{formatNumber(row.original.inTransit, locale)}</span>,
      },
      {
        accessorKey: "reorderPoint",
        header: t("fieldReorderPoint"),
        cell: ({ row }) => <span className="tabular-nums">{formatNumber(row.original.reorderPoint, locale)}</span>,
      },
      {
        id: "alert",
        header: t("colAlerts"),
        cell: ({ row }) =>
          row.original.lowStock ? (
            <StatusBadge tone={row.original.alertType === "out_of_stock" ? "danger" : "warning"}>
              {row.original.alertType === "out_of_stock" ? t("alertOut") : t("alertLow")}
            </StatusBadge>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      ...(canAdjust
        ? [
            {
              id: "actions",
              header: t("colActions"),
              cell: ({ row }: { row: { original: StockLevelDTO } }) => (
                <div className="flex flex-wrap gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 cursor-pointer"
                    onClick={() => setAdjustTarget(row.original)}
                  >
                    <SlidersHorizontal className="size-4" aria-hidden="true" />
                    {t("adjustStock")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 cursor-pointer"
                    onClick={() => setTransferSeed(row.original)}
                  >
                    <ArrowRightLeft className="size-4" aria-hidden="true" />
                    {t("transferStock")}
                  </Button>
                  <Button type="button" size="sm" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setReturnTarget(row.original)}>
                    {t("recordReturn")}
                  </Button>
                  {canReorder ? (
                    <Button type="button" size="sm" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setReorderTarget(row.original)}>
                      {t("reorderSettings")}
                    </Button>
                  ) : null}
                </div>
              ),
            } satisfies ColumnDef<StockLevelDTO>,
          ]
        : []),
    ],
    [canAdjust, canReorder, locale, showExpired, t, tBatches]
  );

  const table = useReactTable({
    data: list.rows,
    columns,
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (r) => `${r.warehouseId}:${r.productId}`,
  });

  const exportQs = searchParams.toString();
  const totalPages = Math.max(1, Math.ceil(list.total / list.pageSize));

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-base font-semibold">{t("inventoryTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("inventorySubtitle")}</p>
      </header>

      <LocationsPanel
        warehouses={warehouses}
        binsByWarehouse={binsByWarehouse}
        canManage={canManageLocations}
        usage={warehouseUsage}
      />

      {virtualCombos.length > 0 ? (
        <section className="space-y-2 rounded-md border p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-medium">{t("virtualCombosTitle")}</h2>
            <ComboBadge />
          </div>
          <p className="text-xs text-muted-foreground">{t("virtualCombosHint")}</p>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="p-2">{t("colSku")}</th>
                  <th className="p-2">{t("colName")}</th>
                  <th className="p-2 tabular-nums">{t("colAvailable")}</th>
                  <th className="p-2">{t("colActions")}</th>
                </tr>
              </thead>
              <tbody>
                {virtualCombos.map((p) => (
                  <tr key={p.id} className="border-b">
                    <td className="p-2 font-mono tabular-nums">{p.sku}</td>
                    <td className="p-2">{p.name}</td>
                    <td className="p-2">
                      <span className="tabular-nums">{formatNumber(p.stock.available, locale)}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{t("virtualAvailabilityShort")}</span>
                    </td>
                    <td className="p-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 cursor-pointer"
                        title={t("bundleStockDerivedHint")}
                        onClick={() => router.push(`/catalog?productId=${p.id}`)}
                      >
                        {t("openProduct")}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <form
        className="grid gap-3 rounded-md border border-border p-3 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          pushFilters({
            q: String(fd.get("q") ?? ""),
            warehouseId: String(fd.get("warehouseId") ?? ""),
            lowStockOnly: fd.get("lowStockOnly") === "on" ? "true" : undefined,
            page: "1",
            pageSize: String(fd.get("pageSize") ?? String(filters.pageSize)),
          });
        }}
      >
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="inv-q">{t("filterSearch")}</Label>
          <Input id="inv-q" name="q" defaultValue={filters.q ?? ""} className="min-h-11 font-mono" autoComplete="off" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="inv-wh">{t("filterWarehouse")}</Label>
          <NativeSelect id="inv-wh" name="warehouseId" defaultValue={filters.warehouseId ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} — {w.name}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="inv-page-size">{t("pageSize")}</Label>
          <NativeSelect id="inv-page-size" name="pageSize" defaultValue={String(filters.pageSize)} className="min-h-11">
            {[50, 100, 200].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </NativeSelect>
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm sm:col-span-2">
          <input name="lowStockOnly" type="checkbox" className="size-4" defaultChecked={filters.lowStockOnly} />
          {t("filterLowStock")}
        </label>
        <div className="flex flex-wrap items-end gap-2 sm:col-span-2">
          <Button type="submit" className="min-h-11 cursor-pointer">
            {t("applyFilters")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer">
                {t("columns")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {table
                .getAllColumns()
                .filter((c) => c.getCanHide())
                .map((column) => (
                  <DropdownMenuItem
                    key={column.id}
                    onSelect={(e) => {
                      e.preventDefault();
                      column.toggleVisibility(!column.getIsVisible());
                    }}
                  >
                    {column.getIsVisible() ? "✓ " : ""}
                    {column.id}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {canExport ? (
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" asChild>
              <a href={`/inventory/export?${exportQs}`}>
                <Download className="size-4" aria-hidden="true" />
                {t("exportCsv")}
              </a>
            </Button>
          ) : null}
        </div>
      </form>

      <p className="text-sm text-muted-foreground tabular-nums">
        {t("resultCount", {
          from: list.total === 0 ? 0 : (list.page - 1) * list.pageSize + 1,
          to: Math.min(list.page * list.pageSize, list.total),
          total: list.total,
        })}
      </p>

      <div className="overflow-x-auto rounded-md border border-border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => (
                  <TableHead key={header.id}>
                    {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns.length} className="text-muted-foreground">
                  {t("emptyStock")}
                </TableCell>
              </TableRow>
            ) : (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted-foreground tabular-nums">
          {t("pageOf", { page: list.page, total: totalPages })}
        </span>
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 cursor-pointer"
            disabled={list.page <= 1}
            onClick={() => pushFilters({ page: String(list.page - 1) })}
          >
            {t("prevPage")}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 cursor-pointer"
            disabled={list.page >= totalPages}
            onClick={() => pushFilters({ page: String(list.page + 1) })}
          >
            {t("nextPage")}
          </Button>
        </div>
      </div>

      {inTransitTransfers.length > 0 ? (
        <section className="space-y-2 rounded-md border p-3">
          <h2 className="text-sm font-medium">{t("inTransitTransfers")}</h2>
          <ul className="divide-y text-sm">
            {inTransitTransfers.map((tr) => (
              <li key={tr.id} className="flex flex-wrap items-center justify-between gap-2 py-2 tabular-nums">
                <div className="min-w-0 space-y-1">
                  <span className="font-mono">
                    {tr.sku}
                    {tr.productDeleted ? <span className="text-muted-foreground"> ({t("deletedSku")})</span> : null}
                  </span>
                  <TransferBatches batches={tr.batches} />
                </div>
                <span>
                  {tr.fromWarehouseCode} → {tr.toWarehouseCode} · {formatNumber(tr.quantity, locale)}
                </span>
                {canAdjust ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 cursor-pointer"
                    onClick={() => setReceiveTransfer(tr)}
                  >
                    {t("receiveTransfer")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          {canAdjust ? (
            <p className="text-xs text-muted-foreground">{t("receiveInAdjust")}</p>
          ) : null}
        </section>
      ) : null}

      <StockAdjustSheet
        open={adjustTarget !== null}
        row={adjustTarget}
        onClose={() => setAdjustTarget(null)}
      />
      <TransferSheet
        open={transferSeed !== null || receiveTransfer !== null}
        seed={transferSeed}
        warehouses={warehouses}
        receiveTransfer={receiveTransfer}
        onClose={() => {
          setTransferSeed(null);
          setReceiveTransfer(null);
        }}
      />
      {returnTarget ? <ReturnSheet key={returnTarget.productId + returnTarget.warehouseId} target={returnTarget} onClose={() => setReturnTarget(null)} /> : null}
      {reorderTarget ? (
        <ReorderSheet
          key={reorderTarget.productId + reorderTarget.warehouseId}
          target={reorderTarget}
          bins={binsByWarehouse[reorderTarget.warehouseId] ?? []}
          onClose={() => setReorderTarget(null)}
        />
      ) : null}
    </div>
  );
}