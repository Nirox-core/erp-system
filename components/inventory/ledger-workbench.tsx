"use client";

import type { ColumnDef } from "@tanstack/react-table";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { ActorName } from "@/components/audit/actor-name";
import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { useListSearch } from "@/components/search/use-list-search";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { SearchPanel } from "@/components/ui/search-panel";
import { resolveActor } from "@/lib/audit/actor";
import type { LedgerEntryDTO, WarehouseDTO } from "@/lib/catalog/dto";
import { negateDecimalQty } from "@/lib/catalog/idempotency";
import { formatDate, formatDateTime, formatNumber, formatSignedNumber } from "@/lib/format";
import type { ListPage } from "@/lib/search/page";

import { StockAdjustSheet, type AdjustPreset } from "./stock-adjust-sheet";

/** Column -> sort of the list. */
const SORTS = { createdAt: "createdAt" };
const PAGE_SIZES = [50, 100, 200];
/** Reached from a product, a transfer or a movement; the ledger has no list of either to choose from. */
const TYPED = ["productId", "transferId"];
const entryId = (row: LedgerEntryDTO) => row.id;

export function LedgerWorkbench({
  list,
  older,
  paged,
  warehouses,
  canAdjust,
  timeZone,
}: {
  list: ListPage<LedgerEntryDTO>;
  /** `beforeSeq` of the next rows, or null at the end. */
  older: string | null;
  /** Not on the first rows. */
  paged: boolean;
  warehouses: WarehouseDTO[];
  canAdjust: boolean;
  timeZone: string;
}) {
  const t = useTranslations("catalog");
  const tBucket = useTranslations("search.value.bucket");
  const tChannels = useTranslations("channels");
  const tBatches = useTranslations("batches");
  const locale = useLocale();
  const [compensate, setCompensate] = useState<AdjustPreset | null>(null);

  const search = useListSearch(list);
  const chosenProduct = list.search.filters.productId?.[0];
  const options = useMemo(() => {
    const row = chosenProduct ? list.rows.find((r) => r.productId === chosenProduct) : undefined;
    return {
      warehouseId: warehouses.map((w) => ({ value: w.id, label: w.code })),
      ...(row ? { productId: [{ value: row.productId, label: row.sku }] } : {}),
    };
  }, [chosenProduct, list.rows, warehouses]);

  const columns = useMemo<ColumnDef<LedgerEntryDTO>[]>(
    () => [
      {
        accessorKey: "createdAt",
        header: t("colWhen"),
        cell: ({ row }) => (
          <time className="tabular-nums whitespace-nowrap" dateTime={row.original.createdAt}>
            {formatDateTime(row.original.createdAt, locale, timeZone)}
          </time>
        ),
      },
      {
        accessorKey: "sku",
        header: t("colSku"),
        cell: ({ row }) => (
          <span className="font-mono tabular-nums">
            {row.original.sku}
            {row.original.productDeleted ? <span className="text-muted-foreground"> ({t("deletedSku")})</span> : null}
          </span>
        ),
      },
      {
        id: "batch",
        header: tBatches("batch"),
        cell: ({ row }) =>
          row.original.batch ? (
            <span className="block whitespace-nowrap text-xs tabular-nums">
              <span className="font-mono">{row.original.batch.batchNumber}</span>
              <span className="block text-muted-foreground">{tBatches("expires", { date: formatDate(row.original.batch.expiryDate, locale, "UTC") })}</span>
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          ),
      },
      {
        accessorKey: "warehouseCode",
        header: t("colWarehouse"),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.warehouseCode}</span>,
      },
      {
        accessorKey: "bucket",
        header: t("bucket"),
        cell: ({ row }) => tBucket(row.original.bucket),
      },
      {
        accessorKey: "quantityDelta",
        header: t("colDelta"),
        cell: ({ row }) => (
          <span className="tabular-nums font-medium">{formatSignedNumber(row.original.quantityDelta, locale)}</span>
        ),
      },
      {
        accessorKey: "balanceAfter",
        header: t("colBalance"),
        cell: ({ row }) => <span className="tabular-nums">{formatNumber(row.original.balanceAfter, locale)}</span>,
      },
      {
        accessorKey: "movementType",
        header: t("movementType"),
        cell: ({ row }) => t(`movement.${row.original.movementType}`),
      },
      {
        id: "actor",
        header: t("colActor"),
        cell: ({ row }) => (
          <span className="line-clamp-2 text-sm">
            <ActorName actor={resolveActor({ userId: row.original.actorUserId, name: row.original.actorName })} />
          </span>
        ),
      },
      {
        accessorKey: "channel",
        header: t("colChannel"),
        cell: ({ row: { original: { channel } } }) => (channel && tChannels.has(channel as "amazon") ? tChannels(channel as "amazon") : (channel ?? "—")),
      },
      {
        id: "reference",
        header: t("colReference"),
        cell: ({ row }) => {
          const r = row.original;
          if (r.transferId) {
            return (
              <Link
                href={`/inventory/ledger?transferId=${r.transferId}`}
                className="font-mono text-xs tabular-nums underline-offset-2 hover:underline"
              >
                {t("transferRef")}
              </Link>
            );
          }
          if (r.referenceType && r.referenceId) {
            return (
              <span className="font-mono text-xs tabular-nums">
                {r.referenceType}:{r.referenceId}
              </span>
            );
          }
          return "—";
        },
      },
      ...(canAdjust
        ? [
            {
              id: "compensate",
              header: t("compensate"),
              cell: ({ row }: { row: { original: LedgerEntryDTO } }) => {
                const e = row.original;
                if (e.movementType !== "adjustment" && e.movementType !== "opening" && e.movementType !== "receipt") {
                  return null;
                }
                const bucket = e.bucket === "in_transit" ? null : e.bucket;
                if (!bucket || bucket === "reserved") return null;
                return (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 cursor-pointer"
                    onClick={() =>
                      setCompensate({
                        warehouseId: e.warehouseId,
                        productId: e.productId,
                        sku: e.sku,
                        bucket,
                        quantityDelta: negateDecimalQty(e.quantityDelta),
                        reason: t("compensateReason", { seq: e.seq }),
                        notes: e.operationId ? `op:${e.operationId}` : undefined,
                        trackExpiry: e.trackExpiry,
                        batchId: e.batch?.id,
                      })
                    }
                  >
                    {t("compensateAction")}
                  </Button>
                );
              },
            } satisfies ColumnDef<LedgerEntryDTO>,
          ]
        : []),
    ],
    [canAdjust, locale, t, tBatches, timeZone]
  );

  const table = useListTable({ list, search, options, columns, rowId: entryId, sorts: SORTS });

  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <h1 className="text-base font-semibold">{t("ledgerTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("ledgerSubtitle")}</p>
        <StatusBadge tone="info">{t("ledgerReadOnly")}</StatusBadge>
      </header>

      <SearchPanel search={search} options={options} label={t("filterSearch")} placeholder={t("filterSearchHint")} typed={TYPED} />
      <ColumnsMenu table={table.table} />
      <ListTable state={table} empty={t("emptyLedger")} />

      {list.groups ? (
        <ListPager list={list} search={search} />
      ) : (
        // The ledger only grows: it is read from a position, not by page number, and never counted as a whole.
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm tabular-nums text-muted-foreground">{t("ledgerRowCount", { count: list.rows.length })}</p>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <span className="whitespace-nowrap">{t("pageSize")}</span>
              <NativeSelect className="min-h-11 w-20 tabular-nums" value={list.pageSize} onChange={(e) => search.patch({ limit: e.target.value, beforeSeq: undefined })}>
                {(PAGE_SIZES.includes(list.pageSize) ? PAGE_SIZES : [list.pageSize, ...PAGE_SIZES].sort((a, b) => a - b)).map((n) => <option key={n} value={n}>{n}</option>)}
              </NativeSelect>
            </label>
            {paged ? <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={search.pending} onClick={() => search.patch({ beforeSeq: undefined })}>{t("ledgerStart")}</Button> : null}
            {older ? <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={search.pending} onClick={() => search.patch({ beforeSeq: older })}>{t(list.search.sort?.dir === "asc" ? "loadNewer" : "loadOlder")}</Button> : null}
          </div>
        </div>
      )}

      <StockAdjustSheet open={compensate !== null} row={null} preset={compensate} onClose={() => setCompensate(null)} />
    </div>
  );
}