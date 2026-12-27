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
import { useCallback, useMemo, useState, useTransition } from "react";

import { fetchChannelOrdersAction } from "@/app/(dashboard)/orders/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { PickListCreateSheet } from "@/components/logistics/pick-list-create-sheet";
import { ScanPackLink } from "@/components/logistics/scan-pack-link";
import { useActionMessage } from "@/components/settings/use-action-message";
import { orderStatusTone, StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { TransportSettingsDTO } from "@/lib/tax/transport-schemas";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import type { OrderBatchAllocationDTO } from "@/lib/inventory/dto";
import { formatDateTime, formatMoney } from "@/lib/format";
import { channelKey, orderStatusKey } from "@/lib/i18n-keys";
import type { B2bAccountDto, OrderDetail, OrderEwayBillDto, OrderListItem, StoreSalesDto } from "@/lib/orders/dto";
import { ORDER_CHANNELS, ORDER_STATUSES, PAYMENT_TYPES, type OrderListFilters } from "@/lib/orders/schemas";
import type { ManualStoreDTO } from "@/lib/marketplace/store-dto";
import type { ConnectionDTO } from "@/lib/marketplace/dto";
import type { TaxCodeTable } from "@/lib/tax/rates";

import { OrderCreateDrawer } from "./order-create-drawer";
import { OrderDetailDrawer } from "./order-detail-drawer";
import { OrderImportDrawer } from "./order-import-drawer";
import { orderTags } from "./urgency";

type TaxOption = { id: string; name: string; countryCode: string; taxRegime: string; isDefault: boolean; taxCodes: TaxCodeTable };

export function OrdersWorkbench({
  rows,
  total,
  filters,
  nowMs,
  canManage,
  canFulfil,
  canDocuments,
  canViewMoney,
  canOverrideTax,
  canSaveTaxOnItem,
  transport,
  canLogisticsView,
  canLogisticsDispatch,
  canManageShippingMode,
  detail,
  ewayBills,
  batchAllocations,
  orderRefunds,
  canCreateReturn,
  openNew,
  presetAccountId,
  warehouses,
  accounts,
  taxProfiles,
  connections,
  stores,
  storeSales,
  canExport,
  sandbox,
  baseCurrency,
  timeZone,
  historySlot,
}: {
  rows: OrderListItem[];
  total: number;
  filters: OrderListFilters;
  nowMs: number;
  canManage: boolean;
  canFulfil: boolean;
  canDocuments: boolean;
  canViewMoney: boolean;
  canOverrideTax: boolean;
  canSaveTaxOnItem: boolean;
  transport: TransportSettingsDTO | null;
  canLogisticsView: boolean;
  canLogisticsDispatch: boolean;
  canManageShippingMode: boolean;
  detail: OrderDetail | null;
  ewayBills: OrderEwayBillDto[];
  batchAllocations: OrderBatchAllocationDTO[];
  orderRefunds: React.ComponentProps<typeof OrderDetailDrawer>["orderRefunds"];
  canCreateReturn: boolean;
  openNew: boolean;
  presetAccountId: string | null;
  warehouses: WarehouseDTO[];
  accounts: B2bAccountDto[];
  taxProfiles: TaxOption[];
  connections: ConnectionDTO[];
  stores: ManualStoreDTO[];
  storeSales: StoreSalesDto[];
  canExport: boolean;
  sandbox: boolean;
  baseCurrency: string | null;
  timeZone: string;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("orders");
  const tChannels = useTranslations("channels");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({});
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [open, setOpen] = useState<"import" | "pick" | null>(null);
  const [connectionId, setConnectionId] = useState(connections.find((c) => c.mode === "sandbox")?.id ?? connections[0]?.id ?? "");

  const pushFilters = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/orders?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const columns = useMemo<ColumnDef<OrderListItem>[]>(() => {
    const cols: ColumnDef<OrderListItem>[] = [
      {
        id: "select",
        enableHiding: false,
        header: ({ table }) => (
          <input type="checkbox" className="size-4" checked={table.getIsAllPageRowsSelected()} onChange={table.getToggleAllPageRowsSelectedHandler()} aria-label={t("selectAll")} />
        ),
        cell: ({ row }) => (
          <input type="checkbox" className="size-4" checked={row.getIsSelected()} onChange={row.getToggleSelectedHandler()} aria-label={t("selectRow", { number: row.original.orderNumber ?? row.original.id })} />
        ),
      },
      {
        id: "order",
        header: t("colOrder"),
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer text-left font-mono tabular-nums underline-offset-2 hover:underline" onClick={() => pushFilters({ orderId: row.original.id, new: undefined })}>
            {row.original.orderNumber ?? row.original.externalOrderId ?? t("untitled")}
          </button>
        ),
      },
      {
        id: "channel",
        header: t("channel"),
        cell: ({ row }) => <StatusBadge tone="neutral">{tChannels(channelKey(row.original.channel))}</StatusBadge>,
      },
      {
        id: "store",
        header: t("soldOn"),
        cell: ({ row }) =>
          row.original.store ? (
            <span className="block">
              {row.original.store.name}
              <span className="block font-mono text-xs tabular-nums text-muted-foreground">{row.original.store.orderRef}</span>
            </span>
          ) : (
            "—"
          ),
      },
      {
        id: "customer",
        header: t("customer"),
        cell: ({ row }) => row.original.customerName ?? "—",
      },
      {
        id: "status",
        header: t("statusLabel"),
        cell: ({ row }) => {
          const tags = orderTags(row.original, nowMs);
          return (
            <div className="flex flex-wrap gap-1">
              <StatusBadge tone={orderStatusTone(row.original.status)}>{t(`status.${orderStatusKey(row.original.status)}`)}</StatusBadge>
              {tags.includes("sla") ? <StatusBadge tone="warning">{t("tagSla")}</StatusBadge> : null}
              {tags.includes("overdue") ? <StatusBadge tone="danger">{t("tagOverdue")}</StatusBadge> : null}
              {tags.includes("cod") ? <StatusBadge tone="info">{t("tagCod")}</StatusBadge> : null}
              {row.original.taxToCheck ? <StatusBadge tone="warning">{t("tagTax")}</StatusBadge> : null}
            </div>
          );
        },
      },
      {
        id: "payment",
        header: t("paymentType"),
        cell: ({ row }) => t(`pay.${row.original.paymentType}` as "pay.prepaid"),
      },
    ];
    if (canViewMoney) {
      cols.push({
        id: "total",
        header: t("grandTotal"),
        cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.grandTotal, row.original.currency, locale)}</span>,
      });
    }
    cols.push(
      {
        id: "placed",
        header: t("placed"),
        cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.placedAt}>{formatDateTime(row.original.placedAt, locale, timeZone)}</time>,
      },
      {
        id: "sla",
        header: t("slaDue"),
        cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.slaDueAt ?? undefined}>{formatDateTime(row.original.slaDueAt, locale, timeZone)}</time>,
      }
    );
    if (canFulfil) {
      cols.push({
        id: "actions",
        enableHiding: false,
        header: () => <span className="sr-only">{t("colActions")}</span>,
        cell: ({ row }) =>
          row.original.status === "confirmed" ? <ScanPackLink orderId={row.original.id} number={row.original.orderNumber ?? row.original.externalOrderId ?? undefined} /> : null,
      });
    }
    return cols;
  }, [canFulfil, canViewMoney, locale, nowMs, pushFilters, t, tChannels, timeZone]);

  const table = useReactTable({
    data: rows,
    columns,
    state: { rowSelection, columnVisibility },
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
    enableRowSelection: true,
  });

  const selected = table.getSelectedRowModel().rows.map((row) => row.original);
  const exportQuery = new URLSearchParams(
    Object.entries(filters).filter(([key, value]) => value && key !== "page" && key !== "pageSize").map(([key, value]) => [key, String(value)])
  ).toString();
  const sandboxConnections = connections.filter((connection) => connection.mode === "sandbox" && connection.syncable);

  function simulate() {
    if (!connectionId) return;
    setError(null);
    startTransition(async () => {
      const result = await fetchChannelOrdersAction({
        connectionId,
        jobType: "order_fetch",
        idempotencyKey: newIdempotencyKey(),
      });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
        return;
      }
      setNotice(result.data.replayed ? t("replayed") : t("queued"));
      router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canManage ? (
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setOpen("import")}>{t("importCsv")}</Button>
            <Button type="button" className="min-h-11" onClick={() => pushFilters({ new: "1", orderId: undefined })}>
              {t("createOrder")}
            </Button>
          </div>
        ) : null}
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}

      <form
        className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          pushFilters({
            q: String(fd.get("q") ?? ""),
            channel: String(fd.get("channel") ?? ""),
            store: String(fd.get("store") ?? ""),
            status: String(fd.get("status") ?? ""),
            paymentType: String(fd.get("paymentType") ?? ""),
            sla: String(fd.get("sla") ?? ""),
            tax: String(fd.get("tax") ?? ""),
            page: "1",
          });
        }}
      >
        <div className="space-y-1.5 sm:col-span-2 lg:col-span-3">
          <Label htmlFor="ord-q">{t("search")}</Label>
          <Input id="ord-q" name="q" defaultValue={filters.q ?? ""} className="min-h-11" />
        </div>
        <FilterSelect id="ord-channel" name="channel" label={t("channel")} value={filters.channel} options={ORDER_CHANNELS.map((id) => ({ id, label: tChannels(channelKey(id)) }))} anyLabel={t("any")} />
        {stores.length > 0 ? (
          <FilterSelect id="ord-store-filter" name="store" label={t("soldOn")} value={filters.store} options={stores.map((s) => ({ id: s.id, label: s.archived ? t("storeArchived", { name: s.name }) : s.name }))} anyLabel={t("any")} />
        ) : null}
        <FilterSelect id="ord-status" name="status" label={t("statusLabel")} value={filters.status} options={ORDER_STATUSES.map((id) => ({ id, label: t(`status.${id}`) }))} anyLabel={t("any")} />
        <FilterSelect id="ord-pay" name="paymentType" label={t("paymentType")} value={filters.paymentType} options={PAYMENT_TYPES.map((id) => ({ id, label: t(`pay.${id}`) }))} anyLabel={t("any")} />
        <FilterSelect id="ord-sla" name="sla" label={t("sla")} value={filters.sla} options={[{ id: "due_soon", label: t("tagSla") }, { id: "overdue", label: t("tagOverdue") }]} anyLabel={t("any")} />
        {canViewMoney ? (
          <FilterSelect id="ord-tax-check" name="tax" label={t("taxFilter")} value={filters.tax} options={[{ id: "check", label: t("tagTax") }]} anyLabel={t("any")} />
        ) : null}
        <div className="flex items-end">
          <Button type="submit" className="min-h-11 w-full">{t("applyFilters")}</Button>
        </div>
      </form>

      {storeSales.length > 0 ? (
        <section aria-labelledby="store-sales" className="space-y-2 rounded-md border p-3">
          <div>
            <h2 id="store-sales" className="text-sm font-medium">{t("storeSales")}</h2>
            <p className="text-xs text-muted-foreground">{t("storeSalesHint")}</p>
          </div>
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {storeSales.map((s) => (
              <li key={s.storeId} className="rounded-md border px-3 py-2 text-sm">
                <p className="truncate text-muted-foreground">{s.archived ? t("storeArchived", { name: s.name }) : s.name}</p>
                <p className="font-medium tabular-nums">{formatMoney(s.total, s.currency, locale)}</p>
                <p className="text-xs text-muted-foreground tabular-nums">{t("storeOrders", { count: s.orders })}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="min-h-11">{t("columns")}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {table.getAllColumns().filter((column) => column.getCanHide()).map((column) => (
              <DropdownMenuItem key={column.id} onSelect={(e) => { e.preventDefault(); column.toggleVisibility(!column.getIsVisible()); }}>
                {column.getIsVisible() ? "✓ " : ""}{String(column.columnDef.header)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {canExport ? (
          <Button type="button" variant="outline" className="min-h-11" asChild>
            <a href={`/orders/export?${exportQuery}`}>{t("exportCsv")}</a>
          </Button>
        ) : null}
        {canFulfil && selected.length > 0 && warehouses.length > 0 ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => setOpen("pick")}>{t("combinedPickList")}</Button>
        ) : null}
        {canDocuments && selected.length > 0 ? (
          <>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => openDocs(selected, "picklist")}>{t("bulkPicklist")}</Button>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => openDocs(selected, "packing_slip")}>{t("bulkPacking")}</Button>
          </>
        ) : null}
        {canViewMoney && selected.some((row) => row.latestInvoiceId) ? (
          <Button type="button" variant="outline" className="min-h-11" onClick={() => openInvoices(selected)}>{t("bulkInvoice")}</Button>
        ) : null}
        {sandbox && canManage && sandboxConnections.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect aria-label={t("connection")} className="min-h-11" value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
              {sandboxConnections.map((connection) => (
                <option key={connection.id} value={connection.id}>{connection.displayName ?? tChannels(channelKey(connection.channel))}</option>
              ))}
            </NativeSelect>
            <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={simulate}>{t("simulate")}</Button>
          </div>
        ) : null}
      </div>

      <p className="text-sm text-muted-foreground tabular-nums">
        {t("resultCount", { from: total === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1, to: Math.min(filters.page * filters.pageSize, total), total })}
      </p>

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => (
                  <TableHead key={header.id}>{header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}</TableHead>
                ))}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {table.getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">{t("empty")}</TableCell>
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

      <div className="flex justify-between gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={filters.page <= 1} onClick={() => pushFilters({ page: String(filters.page - 1) })}>{t("prev")}</Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={filters.page * filters.pageSize >= total} onClick={() => pushFilters({ page: String(filters.page + 1) })}>{t("next")}</Button>
      </div>

      {open === "import" && canManage ? (
        <OrderImportDrawer
          warehouses={warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name }))}
          stores={stores.filter((s) => !s.archived).map((s) => ({ id: s.id, name: s.name }))}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {open === "pick" && canFulfil && selected.length > 0 ? (
        <PickListCreateSheet
          orders={selected.map((o) => ({
            orderId: o.id, orderNumber: o.orderNumber ?? o.externalOrderId ?? t("untitled"), channel: o.channel, storeName: o.store?.name ?? null, status: o.status, warehouseId: o.warehouseId,
          }))}
          preselect
          locations={warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name }))}
          location={selected.find((o) => o.warehouseId)?.warehouseId ?? warehouses[0]?.id ?? ""}
          onClose={() => setOpen(null)}
        />
      ) : null}
      {openNew && canManage ? (
        <OrderCreateDrawer
          key={presetAccountId ?? "new"}
          warehouses={warehouses}
          accounts={accounts}
          taxProfiles={taxProfiles}
          stores={stores.filter((s) => !s.archived)}
          transport={transport}
          canSaveTaxOnItem={canSaveTaxOnItem}
          presetAccountId={presetAccountId}
          baseCurrency={baseCurrency}
          onClose={() => pushFilters({ new: undefined })}
        />
      ) : null}
      {detail ? (
        <OrderDetailDrawer
          key={detail.id}
          order={detail}
          nowMs={nowMs}
          canManage={canManage}
          canFulfil={canFulfil}
          canDocuments={canDocuments}
          canViewMoney={canViewMoney}
          canOverrideTax={canOverrideTax}
          canSaveTaxOnItem={canSaveTaxOnItem}
          transport={transport}
          taxProfiles={taxProfiles}
          canLogisticsView={canLogisticsView}
          canLogisticsDispatch={canLogisticsDispatch}
          canManageShippingMode={canManageShippingMode}
          ewayBills={ewayBills}
          batchAllocations={batchAllocations}
          orderRefunds={orderRefunds}
          canCreateReturn={canCreateReturn}
          timeZone={timeZone}
          historySlot={historySlot}
          onClose={() => pushFilters({ orderId: undefined })}
        />
      ) : null}
    </div>
  );
}

function FilterSelect({
  id,
  name,
  label,
  value,
  options,
  anyLabel,
}: {
  id: string;
  name: string;
  label: string;
  value?: string;
  options: { id: string; label: string }[];
  anyLabel: string;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <NativeSelect id={id} name={name} defaultValue={value ?? ""} className="min-h-11">
        <option value="">{anyLabel}</option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>{option.label}</option>
        ))}
      </NativeSelect>
    </div>
  );
}

function openDocs(rows: OrderListItem[], kind: "picklist" | "packing_slip") {
  for (const row of rows.slice(0, 20)) window.open(`/orders/${row.id}/documents/${kind}`, "_blank", "noopener");
}

function openInvoices(rows: OrderListItem[]) {
  for (const row of rows) {
    if (row.latestInvoiceId) window.open(`/invoices/${row.latestInvoiceId}/pdf?format=a4`, "_blank", "noopener");
  }
}
