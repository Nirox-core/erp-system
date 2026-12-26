"use client";

import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
import { Columns3, Wand2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";

import {
  deactivateListingAction,
  pushListingInventoryAction,
  queueListingUpdateAction,
} from "@/app/(dashboard)/integrations/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { listingBusy, listingNeedsAction } from "@/lib/marketplace/display";
import type { ConnectionDTO, ConnectorCatalogEntry, ListingDTO, ListingListResult } from "@/lib/marketplace/dto";
import type { ListingFilters } from "@/lib/marketplace/schemas";
import { formatMoney, formatNumber } from "@/lib/format";

import { ChannelLabel } from "./channel-label";
import { CrossListingWizard } from "./cross-listing-wizard";
import { ListingDetailDrawer } from "./listing-detail-drawer";
import { ListingStatusBadge } from "./listing-status-badge";

type ProductPick = { id: string; sku: string; name: string; sellingPrice: string | null; currency: string | null; trackExpiry: boolean };

function idempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

function externalIdLabel(channel: string, t: ReturnType<typeof useTranslations<"integrations">>): string {
  if (channel === "amazon") return t("idAsin");
  if (channel === "flipkart") return t("idFsn");
  if (channel === "shopify") return t("idShopifyVariant");
  return t("fieldExternalListingId");
}

export function ListingsWorkbench({
  list,
  filters,
  connections,
  catalog,
  products,
  defaultCurrency,
  aiListingCost,
  initialWizard = false,
  initialProductId = null,
  canManage,
  warehouses,
  detail,
  catalogByConnector,
  historySlot,
}: {
  list: ListingListResult;
  filters: ListingFilters;
  connections: ConnectionDTO[];
  catalog: ConnectorCatalogEntry[];
  products: ProductPick[];
  defaultCurrency: string | null;
  aiListingCost: number;
  initialWizard?: boolean;
  initialProductId?: string | null;
  canManage: boolean;
  /** Locations for Add stock in the wizard; empty when this role cannot adjust stock. */
  warehouses: { id: string; code: string; name: string }[];
  detail: ListingDTO | null;
  catalogByConnector: Map<string, ConnectorCatalogEntry>;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("integrations");
  const message = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({});
  const [sorting, setSorting] = useState<SortingState>([]);
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [rowFeedback, setRowFeedback] = useState<Record<string, string>>({});
  const [wizardOpen, setWizardOpen] = useState(initialWizard);
  useEffect(() => {
    if (initialWizard) setWizardOpen(true);
  }, [initialWizard, initialProductId]);

  const listingId = searchParams.get("listingId");

  const pushFilters = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === "") next.delete(k);
        else next.set(k, v);
      }
      router.push(`/integrations/listings?${next.toString()}`);
    },
    [router, searchParams]
  );

  const openDetail = detail ?? (listingId ? list.rows.find((r) => r.id === listingId) ?? null : null);

  const columns = useMemo<ColumnDef<ListingDTO>[]>(() => {
    const cols: ColumnDef<ListingDTO>[] = [
      {
        id: "select",
        header: ({ table }) =>
          canManage ? (
            <input
              type="checkbox"
              className="size-4 cursor-pointer"
              checked={table.getIsAllPageRowsSelected()}
              onChange={table.getToggleAllPageRowsSelectedHandler()}
              aria-label={t("selectAllOnPage")}
            />
          ) : null,
        cell: ({ row }) =>
          canManage ? (
            <input
              type="checkbox"
              className="size-4 cursor-pointer"
              checked={row.getIsSelected()}
              disabled={listingBusy(row.original)}
              aria-label={t("selectListing", { sku: row.original.externalSku })}
              onChange={row.getToggleSelectedHandler()}
            />
          ) : null,
        enableSorting: false,
      },
      {
        accessorKey: "productSku",
        header: t("colSku"),
        cell: ({ row }) => (
          <button
            type="button"
            className="min-h-11 cursor-pointer font-mono text-sm tabular-nums underline-offset-2 hover:underline"
            onClick={() => pushFilters({ listingId: row.original.id })}
          >
            {row.original.productSku}
          </button>
        ),
      },
      {
        id: "channel",
        header: t("colChannel"),
        cell: ({ row }) => (
          <ChannelLabel channel={row.original.channel} region={row.original.region} connectorId={row.original.connectorId} />
        ),
      },
      {
        id: "status",
        header: t("colStatus"),
        cell: ({ row }) => (
          <div className="space-y-1">
            <ListingStatusBadge
              status={row.original.status}
              onActionRequired={() => pushFilters({ listingId: row.original.id })}
            />
            {listingNeedsAction(row.original.status) && listingBusy(row.original) ? (
              <p className="text-xs text-muted-foreground">{t("listingResending")}</p>
            ) : null}
            {rowFeedback[row.original.id] ? (
              <p className="text-xs text-amber-700 dark:text-amber-400">{rowFeedback[row.original.id]}</p>
            ) : null}
          </div>
        ),
      },
      {
        id: "external",
        header: t("colExternalId"),
        cell: ({ row }) => (
          <div className="text-xs">
            <span className="text-muted-foreground">{externalIdLabel(row.original.channel, t)}</span>
            <p className="font-mono tabular-nums">{row.original.externalListingId ?? "—"}</p>
          </div>
        ),
      },
      {
        id: "price",
        header: t("colPrice"),
        cell: ({ row }) => (
          <span className="tabular-nums">{formatMoney(row.original.sellingPrice, row.original.currency ?? defaultCurrency, locale)}</span>
        ),
      },
      {
        accessorKey: "lastPushedQty",
        header: t("colPushedQty"),
        cell: ({ row }) => <span className="tabular-nums">{formatNumber(row.original.lastPushedQty, locale)}</span>,
      },
    ];
    return cols;
  }, [canManage, defaultCurrency, locale, pushFilters, rowFeedback, t]);

  const table = useReactTable({
    data: list.rows,
    columns,
    state: { rowSelection, sorting, columnVisibility },
    onRowSelectionChange: setRowSelection,
    onSortingChange: setSorting,
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getRowId: (row) => row.id,
    enableRowSelection: (row) => canManage && !listingBusy(row.original),
  });

  const selectedIds = table.getSelectedRowModel().rows.map((r) => r.original.id);

  function bulk(op: "queue" | "deactivate" | "push") {
    if (!canManage || selectedIds.length === 0) return;
    setActionError(null);
    setRowFeedback({});
    startTransition(async () => {
      const feedback: Record<string, string> = {};
      let anyOk = false;
      for (const listingId of selectedIds) {
        const listing = list.rows.find((r) => r.id === listingId);
        if (!listing || listing.status === "queued") {
          feedback[listingId] = t("bulkSkippedQueued");
          continue;
        }
        const key = idempotencyKey();
        const res =
          op === "queue"
            ? await queueListingUpdateAction({ listingId, idempotencyKey: key })
            : op === "deactivate"
              ? await deactivateListingAction({ listingId, idempotencyKey: key })
              : await pushListingInventoryAction({ listingId, idempotencyKey: key });
        if (res.ok) anyOk = true;
        else feedback[listingId] = message(res);
      }
      setRowFeedback(feedback);
      if (!anyOk && Object.keys(feedback).length) setActionError(t("bulkAllFailed"));
      else router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("listingsTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("listingsSubtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11" onClick={() => setWizardOpen(true)}>
            <Wand2 className="size-4" aria-hidden="true" />
            {t("openWizard")}
          </Button>
        ) : null}
      </div>

      {actionError ? <Alert variant="destructive">{actionError}</Alert> : null}

      <div className="flex flex-wrap items-end gap-3 rounded-md border p-3">
        <div className="min-w-[12rem] flex-1 space-y-1">
          <Label htmlFor="lf-q">{t("filterSearch")}</Label>
          <Input
            id="lf-q"
            defaultValue={filters.q ?? ""}
            className="min-h-11"
            onKeyDown={(e) => {
              if (e.key === "Enter") pushFilters({ q: (e.target as HTMLInputElement).value, page: "1" });
            }}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="lf-conn">{t("filterChannel")}</Label>
          <NativeSelect
            id="lf-conn"
            className="min-h-11"
            defaultValue={filters.connectionId ?? ""}
            onChange={(e) => pushFilters({ connectionId: e.target.value || undefined, page: "1" })}
          >
            <option value="">{t("filterAny")}</option>
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.channel} {c.region}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="lf-status">{t("filterStatus")}</Label>
          <NativeSelect
            id="lf-status"
            className="min-h-11"
            defaultValue={filters.status === "rejected" || filters.status === "error" ? "action_required" : (filters.status ?? "")}
            onChange={(e) => pushFilters({ status: e.target.value || undefined, page: "1" })}
          >
            <option value="">{t("filterAny")}</option>
            {(["draft", "queued", "live", "action_required", "deactivating", "inactive"] as const).map((s) => (
              <option key={s} value={s}>
                {t(s === "action_required" ? "listingStatus.actionRequired" : `listingStatus.${s}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="min-h-11">
              <Columns3 className="size-4" aria-hidden="true" />
              {t("columns")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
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
      </div>

      {canManage && selectedIds.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => bulk("queue")}>
            {t("bulkQueueUpdate")}
          </Button>
          <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => bulk("push")}>
            {t("bulkPushInventory")}
          </Button>
          <Button type="button" variant="destructive" className="min-h-11" disabled={pending} onClick={() => bulk("deactivate")}>
            {t("bulkDeactivate")}
          </Button>
          <span className="self-center text-sm text-muted-foreground tabular-nums">{selectedIds.length} selected</span>
        </div>
      ) : null}

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((hg) => (
              <TableRow key={hg.id}>
                {hg.headers.map((header) => (
                  <TableHead key={header.id}>
                    {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                  </TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length ? (
              table.getRowModel().rows.map((row) => (
                <TableRow key={row.id} data-state={row.getIsSelected() ? "selected" : undefined}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">
                  {t("noListings")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <ListingsPager list={list} pushFilters={pushFilters} t={t} locale={locale} />

      <CrossListingWizard
        key={initialProductId ?? "wizard"}
        open={wizardOpen}
        onOpenChange={setWizardOpen}
        connections={connections}
        catalog={catalog}
        products={products}
        initialProductId={initialProductId}
        defaultCurrency={defaultCurrency}
        aiListingCost={aiListingCost}
        warehouses={warehouses}
      />

      <ListingDetailDrawer
        listing={openDetail}
        catalogEntry={openDetail?.connectorId ? catalogByConnector.get(openDetail.connectorId) ?? null : null}
        canManage={canManage}
        historySlot={historySlot}
        onClose={() => pushFilters({ listingId: undefined })}
      />
    </div>
  );
}

function ListingsPager({
  list,
  pushFilters,
  t,
  locale,
}: {
  list: ListingListResult;
  pushFilters: (p: Record<string, string | undefined>) => void;
  t: ReturnType<typeof useTranslations<"integrations">>;
  locale: string;
}) {
  const totalPages = Math.max(1, Math.ceil(list.total / list.pageSize));
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <p className="text-muted-foreground tabular-nums">
        {formatNumber(list.total, locale)} {t("rowsTotal")}
      </p>
      <div className="flex gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={list.page <= 1}
          onClick={() => pushFilters({ page: String(list.page - 1) })}
        >
          {t("prevPage")}
        </Button>
        <span className="self-center tabular-nums">
          {list.page} / {totalPages}
        </span>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={list.page >= totalPages}
          onClick={() => pushFilters({ page: String(list.page + 1) })}
        >
          {t("nextPage")}
        </Button>
      </div>
    </div>
  );
}