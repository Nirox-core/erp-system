"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from "@tanstack/react-table";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useRef, useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import {
  bulkDispatchAction,
  createManifestAction,
  runSandboxCourierAction,
  schedulePickupAction,
} from "@/app/(dashboard)/logistics/actions";
import { Pager } from "@/components/crm/pager";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { RowCheckbox } from "@/components/search/row-checkbox";
import { useListSearch } from "@/components/search/use-list-search";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchPanel } from "@/components/ui/search-panel";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActionErrorToast } from "@/components/ui/toaster";
import { channelKey } from "@/lib/i18n-keys";
import { formatDateTime } from "@/lib/format";
import type { DispatchQueueItem, ShipmentListItem } from "@/lib/logistics/dto";
import { bulkDispatchSchema } from "@/lib/logistics/schemas";
import type { OrderDetail } from "@/lib/orders/dto";
import type { ListPage } from "@/lib/search/page";

import { DispatchDrawer } from "./dispatch-drawer";
import { RouteBadge, ShipmentStatusBadge, ShippingModeBadge } from "./logistics-badges";
import { ScanPackLink, solvedByPackScan } from "./scan-pack-link";
import { ShipmentDetailDrawer } from "./shipment-detail-drawer";

/** Column -> sort of the list. */
const SORTS = { awb: "awb", createdAt: "createdAt" };
const HIDDEN_COLUMNS = ["createdAt"];
/** Manifests are made by the people who dispatch. */
const DISPATCH_FILTERS = ["unmanifested"];
const NO_FILTERS: readonly string[] = [];
const shipmentRowId = (row: ShipmentListItem) => row.id;

export function ShipmentsWorkbench({
  list,
  providers,
  warehouses,
  view,
  dispatch,
  canDispatch,
  canViewCost,
  canCancel,
  dispatchOrder,
  dispatchQueueItem,
  shipmentDetail,
  sandboxEnabled,
  sandboxWorkspace,
  weightUnit,
  dimensionUnit,
  publicTrackBase,
  timeZone,
  historySlot,
}: {
  list: ListPage<ShipmentListItem>;
  providers: { id: string; name: string }[];
  warehouses: { id: string; name: string }[];
  view: "shipments" | "dispatch";
  /** The orders to book, while that tab is open. */
  dispatch: { rows: DispatchQueueItem[]; total: number; page: number; pageSize: number };
  canDispatch: boolean;
  canViewCost: boolean;
  canCancel: boolean;
  dispatchOrder: OrderDetail | null;
  dispatchQueueItem: DispatchQueueItem | null;
  shipmentDetail: import("@/lib/logistics/dto").ShipmentDetail | null;
  sandboxEnabled: boolean;
  sandboxWorkspace: boolean;
  weightUnit: "kg" | "lb";
  dimensionUnit: "cm" | "in";
  publicTrackBase: string;
  timeZone: string;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("logistics");
  const tSearch = useTranslations("search");
  const tChannels = useTranslations("channels");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const bulkFields = useFormErrors({ groupKey: "bulk-dispatch" });
  const [notice, setNotice] = useState<string | null>(null);
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({});
  // One key per bulk run: replaced once a run has answered, kept when the request itself failed.
  const bulkKey = useRef(newIdempotencyKey());
  const [carton, setCarton] = useState({ length: "30", width: "25", height: "15" });
  const [failures, setFailures] = useState<{ orderId: string; number: string; reason: string; scan: boolean }[]>([]);

  const orderId = searchParams.get("orderId");
  const shipmentId = searchParams.get("shipmentId");

  const search = useListSearch(list);
  const { patch } = search;
  const options = useMemo(
    () => ({
      provider: providers.map((p) => ({ value: p.id, label: p.name })),
      warehouseId: warehouses.map((w) => ({ value: w.id, label: w.name })),
    }),
    [providers, warehouses]
  );

  const shipmentColumns = useMemo<ColumnDef<ShipmentListItem>[]>(
    () => [
      {
        id: "select",
        header: ({ table }) => (
          <RowCheckbox
            checked={table.getIsAllPageRowsSelected()}
            onChange={table.getToggleAllPageRowsSelectedHandler()}
            aria-label={t("selectAll")}
          />
        ),
        cell: ({ row }) => (
          <RowCheckbox
            checked={row.getIsSelected()}
            onChange={row.getToggleSelectedHandler()}
            disabled={!row.getCanSelect()}
            aria-label={t("selectRow")}
          />
        ),
        enableHiding: false,
      },
      {
        accessorKey: "orderNumber",
        header: t("colOrder"),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.orderNumber ?? "—"}</span>,
      },
      {
        accessorKey: "awb",
        header: t("colAwb"),
        // A real button, so the drawer also opens from the keyboard (its click bubbles to the row).
        cell: ({ row }) => (
          <button type="button" className="min-h-11 font-mono tabular-nums underline-offset-4 hover:underline">
            {row.original.awb ?? t("openShipment")}
          </button>
        ),
      },
      {
        id: "route",
        header: t("colRoute"),
        cell: ({ row }) => <RouteBadge route={row.original.route} />,
      },
      {
        accessorKey: "status",
        header: t("colStatus"),
        cell: ({ row }) => <ShipmentStatusBadge status={row.original.status} />,
      },
      {
        accessorKey: "billableWeightKg",
        header: t("colWeight"),
        cell: ({ row }) => <span className="tabular-nums">{row.original.billableWeightKg ?? "—"}</span>,
      },
      {
        accessorKey: "estimatedDeliveryAt",
        header: t("colEdd"),
        cell: ({ row }) => (
          <span className="tabular-nums text-muted-foreground">
            {row.original.estimatedDeliveryAt ? formatDateTime(row.original.estimatedDeliveryAt, locale, timeZone) : "—"}
          </span>
        ),
      },
      {
        accessorKey: "createdAt",
        header: t("colCreated"),
        cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.createdAt}>{formatDateTime(row.original.createdAt, locale, timeZone)}</time>,
      },
    ],
    [locale, t, timeZone]
  );

  const dispatchColumns = useMemo<ColumnDef<DispatchQueueItem>[]>(
    () => [
      {
        id: "select",
        header: ({ table }) => (
          <RowCheckbox checked={table.getIsAllPageRowsSelected()} onChange={table.getToggleAllPageRowsSelectedHandler()} aria-label={t("selectAll")} />
        ),
        cell: ({ row }) => (
          <RowCheckbox checked={row.getIsSelected()} onChange={row.getToggleSelectedHandler()} aria-label={t("selectRow")} />
        ),
      },
      {
        accessorKey: "orderNumber",
        header: t("colOrder"),
        cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.orderNumber ?? "—"}</span>,
      },
      {
        accessorKey: "channel",
        header: t("ruleChannel"),
        cell: ({ row }) => tChannels(channelKey(row.original.channel)),
      },
      {
        id: "mode",
        header: t("colRoute"),
        cell: ({ row }) => <ShippingModeBadge mode={row.original.shippingMode} />,
      },
      {
        id: "dest",
        header: t("colDestination"),
        cell: ({ row }) => (
          <span className="text-muted-foreground">
            {[row.original.city, row.original.postalCode].filter(Boolean).join(" · ") || "—"}
          </span>
        ),
      },
      {
        id: "action",
        header: "",
        cell: ({ row }) => (
          <div className="flex justify-end gap-2">
            {row.original.status === "confirmed" ? <ScanPackLink orderId={row.original.orderId} number={row.original.orderNumber ?? undefined} /> : null}
            <Button
              type="button"
              className="min-h-11 cursor-pointer"
              variant="outline"
              onClick={() => {
                const next = new URLSearchParams(searchParams.toString());
                next.set("orderId", row.original.orderId);
                router.push(`/logistics?${next.toString()}`);
              }}
            >
              {t("openDispatch")}
            </Button>
          </div>
        ),
      },
    ],
    [router, searchParams, t, tChannels]
  );

  const shipmentTable = useListTable({ list, search, options, columns: shipmentColumns, rowId: shipmentRowId, sorts: SORTS, hidden: HIDDEN_COLUMNS, selectable: canDispatch });

  const dispatchTable = useReactTable({
    data: dispatch.rows,
    columns: dispatchColumns,
    state: { rowSelection },
    onRowSelectionChange: setRowSelection,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (r) => r.orderId,
    enableRowSelection: canDispatch,
  });

  const selectedShipmentIds = shipmentTable.selected.map((r) => r.id);
  const selectedOrderIds = dispatchTable.getSelectedRowModel().rows.map((r) => r.original.orderId);

  function closeDrawers() {
    const next = new URLSearchParams(searchParams.toString());
    next.delete("orderId");
    next.delete("shipmentId");
    router.push(`/logistics?${next.toString()}`);
  }

  return (
    <div className="space-y-4">
      <WorkbenchHeader t={t} />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant={view === "shipments" ? "default" : "outline"}
          className="min-h-11"
          onClick={() => patch({ view: "shipments", page: undefined })}
        >
          {t("viewShipments")}
        </Button>
        {canDispatch ? (
          <Button
            type="button"
            variant={view === "dispatch" ? "default" : "outline"}
            className="min-h-11"
            onClick={() => patch({ view: "dispatch", page: undefined })}
          >
            {t("viewDispatch")}
          </Button>
        ) : null}
      </div>

      {view === "shipments" ? (
        <SearchPanel search={search} options={options} label={t("searchPlaceholder")} hidden={canDispatch ? NO_FILTERS : DISPATCH_FILTERS} />
      ) : null}

      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}

      {canDispatch && view === "shipments" && selectedShipmentIds.length > 0 ? (
        <BulkActionBar
          t={t}
          pending={pending}
          onPickup={() => {
            const at = window.prompt(t("pickupAt"), new Date(Date.now() + 3600_000).toISOString());
            if (!at) return;
            setError(null);
            startTransition(async () => {
              const res = await schedulePickupAction({
                shipmentIds: selectedShipmentIds,
                pickupAt: at,
                idempotencyKey: newIdempotencyKey(),
              });
              if (!res.ok) {
                setError(message(res));
                reportError(res);
              } else {
                setNotice(t("saved"));
                shipmentTable.clearSelection();
                router.refresh();
              }
            });
          }}
          onManifest={() => {
            setError(null);
            startTransition(async () => {
              const res = await createManifestAction({ shipmentIds: selectedShipmentIds, idempotencyKey: newIdempotencyKey() });
              if (!res.ok) {
                if (res.error === "shipment_state" && res.detail === "mixed_carriers") setError(t("mixedCarriersHint"));
                else {
                  setError(message(res));
                  reportError(res);
                }
              } else {
                shipmentTable.clearSelection();
                router.refresh();
              }
            });
          }}
          onSandbox={() => {
            startTransition(async () => {
              const res = await runSandboxCourierAction();
              if (!res.ok) setError(message(res));
              else router.refresh();
            });
          }}
          sandboxEnabled={sandboxEnabled}
        />
      ) : null}

      {failures.length > 0 ? (
        <Alert variant="destructive">
          <ul className="space-y-2">
            {failures.map((f) => (
              <li key={f.orderId} className="flex flex-wrap items-center justify-between gap-2">
                <span className="tabular-nums">{f.number}: {f.reason}</span>
                {f.scan ? <ScanPackLink orderId={f.orderId} number={f.number} className="text-foreground" /> : null}
              </li>
            ))}
          </ul>
        </Alert>
      ) : null}

      {canDispatch && view === "dispatch" && selectedOrderIds.length > 0 ? (
        <ErrorForm form={bulkFields} className="flex flex-wrap items-end gap-2" onSubmit={(e) => e.preventDefault()}>
          <fieldset className="flex flex-wrap items-start gap-2">
            <legend className="text-sm font-medium">{t("cartonDims")}</legend>
            {(["length", "width", "height"] as const).map((side) => (
              <div key={side} className="w-24 space-y-1">
                <Label htmlFor={`bulk-${side}`}>{t(`dim_${side}`)}</Label>
                <Input
                  id={`bulk-${side}`} data-field={`carton.${side}`}
                  inputMode="decimal"
                  className="min-h-11 tabular-nums"
                  value={carton[side]}
                  onChange={(e) => setCarton((c) => ({ ...c, [side]: e.target.value }))}
                />
              </div>
            ))}
          </fieldset>
          <Button
            type="button"
            data-form-actions
            className="min-h-11"
            disabled={pending}
            onClick={() => {
              setError(null);
              setNotice(null);
              setFailures([]);
              const input = {
                orderIds: selectedOrderIds,
                carton: { ...carton, dimensionUnit: "cm" as const },
                labelFormat: "thermal_4x6" as const,
                idempotencyKey: bulkKey.current.slice(0, 64),
              };
              if (!bulkFields.validate(bulkDispatchSchema, input)) return;
              startTransition(async () => {
                const res = await bulkDispatchAction(input);
                if (!res.ok) {
                  setError(bulkFields.report(res));
                  return;
                }
                bulkKey.current = newIdempotencyKey();
                const failed = res.data.filter((r) => !r.ok);
                setFailures(
                  failed.map((r) => {
                    const order = dispatch.rows.find((d) => d.orderId === r.orderId)?.orderNumber ?? r.orderId.slice(0, 8);
                    const reason = r.detail === "weight_missing" ? t("weightMissing") : message({ ok: false, error: r.error ?? "unexpected", detail: r.detail } as Parameters<typeof message>[0]);
                    return { orderId: r.orderId, number: order, reason, scan: solvedByPackScan({ error: r.error ?? "unexpected", detail: r.detail } as Parameters<typeof solvedByPackScan>[0]) };
                  })
                );
                setNotice(t("bulkResult", { booked: res.data.length - failed.length, failed: failed.length }));
                setRowSelection({});
                router.refresh();
              });
            }}
          >
            {t("bulkDispatch")}
          </Button>
        </ErrorForm>
      ) : null}

      {view === "shipments" ? (
        <>
          <ColumnsMenu table={shipmentTable.table} />
          <ListTable state={shipmentTable} empty={t("emptyShipments")} onRowClick={(row) => patch({ shipmentId: row.id })} />
          <ListPager list={list} search={search} />
        </>
      ) : (
        <>
          <DispatchTable table={dispatchTable} empty={t("emptyDispatch")} />
          <Pager
            page={dispatch.page} pageSize={dispatch.pageSize} total={dispatch.total} previous={t("previousPage")} next={t("nextPage")}
            summary={t("rowCount", { count: dispatch.total })} onPage={(page) => patch({ page: String(page) })}
            rowsPerPage={tSearch("rowsPerPage")} onPageSize={(size) => patch({ pageSize: size, page: undefined })}
          />
        </>
      )}

      {dispatchOrder ? (
        <DispatchDrawer
          open={!!orderId}
          order={dispatchOrder}
          queueHints={dispatchQueueItem}
          weightUnit={weightUnit}
          dimensionUnit={dimensionUnit}
          canViewCost={canViewCost}
          canDispatch={canDispatch}
          sandboxWorkspace={sandboxWorkspace}
          timeZone={timeZone}
          onClose={closeDrawers}
          onBooked={(id) => {
            const next = new URLSearchParams(searchParams.toString());
            next.delete("orderId");
            next.set("shipmentId", id);
            router.push(`/logistics?${next.toString()}`);
          }}
        />
      ) : null}

      {shipmentDetail && shipmentId ? (
        <ShipmentDetailDrawer
          key={shipmentDetail.id}
          shipment={shipmentDetail}
          canCancel={canCancel}
          canDispatch={canDispatch}
          canViewCost={canViewCost}
          sandboxEnabled={sandboxEnabled}
          publicTrackBase={publicTrackBase}
          timeZone={timeZone}
          historySlot={historySlot}
          onClose={closeDrawers}
        />
      ) : null}
    </div>
  );
}

function WorkbenchHeader({ t }: { t: ReturnType<typeof useTranslations> }) {
  return (
    <div>
      <h1 className="text-base font-semibold">{t("hubTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("hubSubtitle")}</p>
    </div>
  );
}

function BulkActionBar({
  t,
  pending,
  onPickup,
  onManifest,
  onSandbox,
  sandboxEnabled,
}: {
  t: ReturnType<typeof useTranslations>;
  pending: boolean;
  onPickup: () => void;
  onManifest: () => void;
  onSandbox: () => void;
  sandboxEnabled: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onPickup}>
        {t("schedulePickup")}
      </Button>
      <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onManifest}>
        {t("createManifest")}
      </Button>
      {sandboxEnabled ? (
        <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onSandbox}>
          {t("runSandbox")}
        </Button>
      ) : null}
    </div>
  );
}

function DispatchTable({ table, empty }: { table: ReturnType<typeof useReactTable<DispatchQueueItem>>; empty: string }) {
  return (
    <div className="rounded-md border">
      <Table>
        <TableHeader>
          {table.getHeaderGroups().map((hg) => (
            <TableRow key={hg.id}>
              {hg.headers.map((h) => (
                <TableHead key={h.id}>{h.isPlaceholder ? null : flexRender(h.column.columnDef.header, h.getContext())}</TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {table.getRowModel().rows.length === 0 ? (
            <TableRow>
              <TableCell colSpan={table.getAllColumns().length} className="text-muted-foreground">
                {empty}
              </TableCell>
            </TableRow>
          ) : (
            table.getRowModel().rows.map((row) => (
              <TableRow
                key={row.id}
              >
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                ))}
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}