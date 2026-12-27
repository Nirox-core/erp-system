"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { ArrowRightLeft, Download, SlidersHorizontal } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { useListSearch } from "@/components/search/use-list-search";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { SearchPanel } from "@/components/ui/search-panel";
import { ComboBadge } from "@/components/catalog/combo-badge";
import type { ProductDTO, StockLevelDTO, WarehouseDTO } from "@/lib/catalog/dto";
import { formatNumber } from "@/lib/format";
import type { ListPage } from "@/lib/search/page";
import { searchToParams } from "@/lib/search/state";

import { LocationsPanel } from "./locations-panel";
import { ReorderSheet } from "./reorder-sheet";
import { ReturnSheet } from "./return-sheet";
import { StockAdjustSheet } from "./stock-adjust-sheet";
import { TransferBatches, TransferSheet } from "./transfer-sheet";

type UsageHint = { used: number; limit: number | null } | null;

/** Column -> sort of the list. */
const SORTS = { sku: "sku", name: "name", warehouseCode: "warehouse", available: "available" };
const PAGE_SIZES = [50, 100, 200];
const stockId = (row: StockLevelDTO) => `${row.warehouseId}:${row.productId}`;

export function StockWorkbench({
  list,
  facets,
  virtualCombos,
  warehouses,
  canAdjust,
  canManageLocations,
  canReorder,
  canExport,
  warehouseUsage,
  inTransitTransfers,
  binsByWarehouse,
}: {
  list: ListPage<StockLevelDTO>;
  facets: { categories: string[]; brands: string[] };
  /** Virtual combo SKUs (no stock_balances rows) with buildable availability totals. */
  virtualCombos: ProductDTO[];
  warehouses: WarehouseDTO[];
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
  const [adjustTarget, setAdjustTarget] = useState<StockLevelDTO | null>(null);
  const [returnTarget, setReturnTarget] = useState<StockLevelDTO | null>(null);
  const [reorderTarget, setReorderTarget] = useState<StockLevelDTO | null>(null);
  const [transferSeed, setTransferSeed] = useState<StockLevelDTO | null>(null);
  const [receiveTransfer, setReceiveTransfer] = useState<
    (typeof inTransitTransfers)[number] | null
  >(null);

  const search = useListSearch(list);
  const options = useMemo(
    () => ({
      warehouseId: warehouses.map((w) => ({ value: w.id, label: `${w.code} — ${w.name}` })),
      category: facets.categories.map((c) => ({ value: c, label: c })),
      brand: facets.brands.map((b) => ({ value: b, label: b })),
    }),
    [facets, warehouses]
  );

  // Most shops never track expiry: they don't need the column.
  const showExpired = list.groups !== null || list.rows.some((r) => r.trackExpiry || Number(r.expired) > 0);
  const columns = useMemo<ColumnDef<StockLevelDTO>[]>(
    () => [
      {
        accessorKey: "sku",
        header: t("colSku"),
        cell: ({ row }) => (
          <span className="flex flex-col items-start gap-1">
            <span className="whitespace-nowrap font-mono text-sm tabular-nums">{row.original.sku}</span>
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

  const table = useListTable({ list, search, options, columns, rowId: stockId, sorts: SORTS });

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
                    <td className="whitespace-nowrap p-2 font-mono tabular-nums">{p.sku}</td>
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

      <div className="space-y-4">
        <SearchPanel search={search} options={options} label={t("filterSearch")} placeholder={t("filterSearchHint")} />
        <div className="flex flex-wrap items-center gap-2">
          <ColumnsMenu table={table.table} />
          {canExport ? (
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" asChild>
              <a href={`/inventory/export?${searchToParams(list.listKey, list.search)}`}>
                <Download className="size-4" aria-hidden="true" />
                {t("exportCsv")}
              </a>
            </Button>
          ) : null}
        </div>
        <ListTable state={table} empty={t("emptyStock")} />
        <ListPager list={list} search={search} sizes={PAGE_SIZES} />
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