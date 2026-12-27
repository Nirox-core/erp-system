"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useMemo, useState } from "react";

import { ActorName } from "@/components/audit/actor-name";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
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
import { resolveActor } from "@/lib/audit/actor";
import type { LedgerEntryDTO, WarehouseDTO } from "@/lib/catalog/dto";
import type { LedgerFilters } from "@/lib/catalog/schemas";
import { negateDecimalQty } from "@/lib/catalog/idempotency";
import { formatDate, formatDateTime, formatNumber, formatSignedNumber } from "@/lib/format";

import { StockAdjustSheet, type AdjustPreset } from "./stock-adjust-sheet";

export function LedgerWorkbench({
  rows,
  filters,
  warehouses,
  canAdjust,
  timeZone,
}: {
  rows: LedgerEntryDTO[];
  filters: LedgerFilters;
  warehouses: WarehouseDTO[];
  canAdjust: boolean;
  timeZone: string;
}) {
  const t = useTranslations("catalog");
  const tBatches = useTranslations("batches");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [compensate, setCompensate] = useState<AdjustPreset | null>(null);

  const pushFilters = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === "") next.delete(k);
        else next.set(k, v);
      }
      router.push(`/inventory/ledger?${next.toString()}`);
    },
    [router, searchParams]
  );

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
        cell: ({ row }) => <span className="text-xs uppercase">{row.original.bucket.replace("_", " ")}</span>,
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
        cell: ({ row }) => row.original.channel ?? "—",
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

  const table = useReactTable({
    data: rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (r) => r.id,
  });

  const lastSeq = rows.length > 0 ? rows[rows.length - 1]?.seq : undefined;

  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <h1 className="text-base font-semibold">{t("ledgerTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("ledgerSubtitle")}</p>
        <StatusBadge tone="info">{t("ledgerReadOnly")}</StatusBadge>
      </header>

      <form
        className="grid gap-3 rounded-md border border-border p-3 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          pushFilters({
            productId: String(fd.get("productId") ?? ""),
            warehouseId: String(fd.get("warehouseId") ?? ""),
            transferId: String(fd.get("transferId") ?? ""),
            limit: String(fd.get("limit") ?? "50"),
            beforeSeq: undefined,
          });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="led-product">{t("filterProductId")}</Label>
          <Input id="led-product" name="productId" defaultValue={filters.productId ?? ""} className="min-h-11 font-mono text-xs" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="led-wh">{t("filterWarehouse")}</Label>
          <NativeSelect id="led-wh" name="warehouseId" defaultValue={filters.warehouseId ?? ""} className="min-h-11">
            <option value="">{t("filterAny")}</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="led-transfer">{t("filterTransferId")}</Label>
          <Input id="led-transfer" name="transferId" defaultValue={filters.transferId ?? ""} className="min-h-11 font-mono text-xs" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="led-limit">{t("pageSize")}</Label>
          <NativeSelect id="led-limit" name="limit" defaultValue={String(filters.limit)} className="min-h-11">
            {[50, 100, 200].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="flex items-end sm:col-span-2">
          <Button type="submit" className="min-h-11 cursor-pointer">
            {t("applyFilters")}
          </Button>
        </div>
      </form>

      <p className="text-sm text-muted-foreground tabular-nums">{t("ledgerRowCount", { count: rows.length })}</p>

      <div className="overflow-x-auto rounded-md border border-border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => (
                  <TableHead key={header.id} className="whitespace-nowrap">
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
                  {t("emptyLedger")}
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

      {lastSeq ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11 cursor-pointer"
          onClick={() => pushFilters({ beforeSeq: lastSeq })}
        >
          {t("loadOlder")}
        </Button>
      ) : null}

      <StockAdjustSheet open={compensate !== null} row={null} preset={compensate} onClose={() => setCompensate(null)} />
    </div>
  );
}