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

import { createExchangeRateAction, setDocumentSeriesAction } from "@/app/(dashboard)/invoices/actions";
import { queueOrderSyncJobAction } from "@/app/(dashboard)/orders/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { invoiceIsOverdue } from "@/components/orders/urgency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import { saveResponse } from "@/lib/download";
import { formatDate, formatMoney } from "@/lib/format";
import { channelKey } from "@/lib/i18n-keys";
import type { ConnectionDTO } from "@/lib/marketplace/dto";
import type { CashRefundRegisterDto, CreditNoteListItem, DocumentSeriesDto, ExchangeRateDto, InvoiceDetail, InvoiceListItem } from "@/lib/orders/dto";
import { exportKindsFor, type ExportKind } from "@/lib/exports/kinds";
import { ACCOUNTING_FORMATS, DOCUMENT_SERIES } from "@/lib/orders/schemas";

import { InvoiceDrawer, invoiceStatusKey } from "./invoice-drawer";
import { OverdueRemindersSheet, type OverdueReminders } from "./overdue-reminders-sheet";

const INVOICE_STATUSES = ["draft", "issued", "partially_paid", "paid", "void"] as const;

export function InvoicesWorkbench({
  rows,
  total,
  credits,
  filters,
  today,
  invoice,
  refundRegisters,
  refunds,
  canRefund,
  upi,
  canRemind,
  reminders,
  canManage,
  canExport,
  canSeries,
  canFx,
  series,
  rates,
  connections,
  sandbox,
  countryCode,
  canEway,
  timeZone,
  historySlot,
}: {
  rows: InvoiceListItem[];
  total: number;
  credits: { rows: CreditNoteListItem[]; total: number; page: number };
  filters: { q?: string; status?: string; source?: string; from?: string; to?: string; overdue?: boolean; page: number; pageSize: number };
  today: string;
  invoice: InvoiceDetail | null;
  refundRegisters: CashRefundRegisterDto[];
  refunds: React.ComponentProps<typeof InvoiceDrawer>["refunds"];
  canRefund: boolean;
  upi: React.ComponentProps<typeof InvoiceDrawer>["upi"];
  canRemind: boolean;
  /** Loaded while the panel is open. */
  reminders: OverdueReminders | null;
  canManage: boolean;
  canExport: boolean;
  canSeries: boolean;
  canFx: boolean;
  series: DocumentSeriesDto[];
  rates: ExchangeRateDto[];
  connections: ConnectionDTO[];
  sandbox: boolean;
  countryCode: string | null;
  canEway: boolean;
  timeZone: string;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("invoices");
  const tSeries = useTranslations("fyPrefix");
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
  const [showExport, setShowExport] = useState(false);

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/invoices?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  const columns = useMemo<ColumnDef<InvoiceListItem>[]>(
    () => [
      {
        id: "select",
        enableHiding: false,
        header: ({ table }) => (
          <input type="checkbox" className="size-4" aria-label={t("selectAll")} checked={table.getIsAllPageRowsSelected()} onChange={table.getToggleAllPageRowsSelectedHandler()} />
        ),
        cell: ({ row }) => (
          <input type="checkbox" className="size-4" aria-label={row.original.invoiceNumber} checked={row.getIsSelected()} onChange={row.getToggleSelectedHandler()} />
        ),
      },
      {
        id: "number",
        header: t("number"),
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ invoiceId: row.original.id })}>
            {row.original.invoiceNumber}
          </button>
        ),
      },
      {
        id: "source",
        header: t("sourceLabel"),
        cell: ({ row }) => (
          <StatusBadge tone="neutral">
            {row.original.channel ? tChannels(channelKey(row.original.channel)) : t(`source.${row.original.source === "marketplace" ? "marketplace" : "erp"}`)}
          </StatusBadge>
        ),
      },
      { id: "buyer", header: t("buyer"), cell: ({ row }) => row.original.buyerName ?? "—" },
      {
        id: "status",
        header: t("statusLabel"),
        cell: ({ row }) => (
          <span className="inline-flex gap-1">
            <StatusBadge tone={row.original.status === "paid" ? "success" : row.original.status === "void" ? "danger" : "info"}>
              {t(invoiceStatusKey(row.original))}
            </StatusBadge>
            {invoiceIsOverdue(row.original, today) ? <StatusBadge tone="warning">{t("overdue")}</StatusBadge> : null}
          </span>
        ),
      },
      { id: "currency", header: t("currency"), cell: ({ row }) => <span className="font-mono tabular-nums">{row.original.currency}</span> },
      { id: "total", header: t("grand"), cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.grandTotal, row.original.currency, locale)}</span> },
      { id: "balance", header: t("balance"), cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.balanceDue, row.original.currency, locale)}</span> },
      { id: "due", header: t("due"), cell: ({ row }) => <time className="tabular-nums" dateTime={row.original.dueDate ?? undefined}>{formatDate(row.original.dueDate, locale, "UTC")}</time> },
    ],
    [locale, push, t, tChannels, today]
  );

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

  function fetchInvoices() {
    const targets = selected.filter((row) => row.orderId);
    if (targets.length === 0) {
      setError(t("selectRows"));
      return;
    }
    setError(null);
    startTransition(async () => {
      for (const row of targets) {
        if (!row.orderId) continue;
        const result = await queueOrderSyncJobAction({
          jobType: "invoice_fetch",
          orderId: row.orderId,
          idempotencyKey: newIdempotencyKey(),
        });
        if (!result.ok) {
          fail(result);
          return;
        }
      }
      setNotice(t("queued"));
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
        <div className="flex flex-wrap gap-2">
          {sandbox && canManage ? (
            <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={fetchInvoices}>{t("fetchInvoices")}</Button>
          ) : null}
          {canRemind ? (
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => push({ reminders: "1", invoiceId: undefined })}>{t("overdueReminders")}</Button>
          ) : null}
          {canExport ? (
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setShowExport((value) => !value)}>{t("export")}</Button>
          ) : null}
        </div>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      {connections.length === 0 && sandbox ? <p className="text-sm text-muted-foreground">{t("noConnections")}</p> : null}

      <form
        className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({
            q: String(fd.get("q") ?? ""),
            status: String(fd.get("status") ?? ""),
            source: String(fd.get("source") ?? ""),
            from: String(fd.get("from") ?? ""),
            to: String(fd.get("to") ?? ""),
            overdue: fd.get("overdue") === "on" ? "1" : undefined,
            page: "1",
          });
        }}
      >
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="inv-q">{t("search")}</Label>
          <Input id="inv-q" name="q" defaultValue={filters.q ?? ""} className="min-h-11" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="inv-status">{t("statusLabel")}</Label>
          <NativeSelect id="inv-status" name="status" defaultValue={filters.status ?? ""} className="min-h-11">
            <option value="">{t("any")}</option>
            {INVOICE_STATUSES.map((status) => <option key={status} value={status}>{t(`status.${status}`)}</option>)}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="inv-source">{t("sourceLabel")}</Label>
          <NativeSelect id="inv-source" name="source" defaultValue={filters.source ?? ""} className="min-h-11">
            <option value="">{t("any")}</option>
            <option value="erp">{t("source.erp")}</option>
            <option value="marketplace">{t("source.marketplace")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="inv-from">{t("from")}</Label>
          <Input id="inv-from" name="from" type="date" defaultValue={filters.from ?? ""} className="min-h-11 tabular-nums" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="inv-to">{t("to")}</Label>
          <Input id="inv-to" name="to" type="date" defaultValue={filters.to ?? ""} className="min-h-11 tabular-nums" />
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" name="overdue" defaultChecked={filters.overdue} className="size-4" />
          {t("overdueOnly")}
        </label>
        <Button type="submit" className="min-h-11">{t("apply")}</Button>
      </form>

      {showExport && canExport ? <ExportPanel kinds={exportKindsFor(countryCode)} /> : null}

      <div className="flex flex-wrap gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="min-h-11">{t("columns")}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {table.getAllColumns().filter((column) => column.getCanHide()).map((column) => (
              <DropdownMenuItem key={column.id} onSelect={(event) => { event.preventDefault(); column.toggleVisibility(!column.getIsVisible()); }}>
                {String(column.columnDef.header)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {canExport && selected.length > 0 ? (
          <Button type="button" variant="outline" className="min-h-11" onClick={() => selected.forEach((row) => window.open(`/invoices/${row.id}/pdf?format=a4`, "_blank", "noopener"))}>
            {t("bulkPdf")}
          </Button>
        ) : null}
      </div>

      <p className="text-sm tabular-nums text-muted-foreground">{t("resultCount", { from: total === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1, to: Math.min(filters.page * filters.pageSize, total), total })}</p>
      <DataTable table={table} empty={t("empty")} />
      <div className="flex justify-between">
        <Button type="button" variant="outline" className="min-h-11" disabled={filters.page <= 1} onClick={() => push({ page: String(filters.page - 1) })}>{t("prev")}</Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={filters.page * filters.pageSize >= total} onClick={() => push({ page: String(filters.page + 1) })}>{t("next")}</Button>
      </div>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">{t("creditNotes")}</h2>
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("creditNumber")}</TableHead>
                <TableHead>{t("invoice")}</TableHead>
                <TableHead>{t("buyer")}</TableHead>
                <TableHead>{t("amount")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {credits.rows.length === 0 ? (
                <TableRow><TableCell colSpan={4} className="text-muted-foreground">{t("noCredits")}</TableCell></TableRow>
              ) : credits.rows.map((note) => (
                <TableRow key={note.id}>
                  <TableCell className="font-mono tabular-nums">{note.creditNumber}</TableCell>
                  <TableCell className="font-mono tabular-nums">{note.invoiceNumber}</TableCell>
                  <TableCell>{note.buyerName ?? "—"}</TableCell>
                  <TableCell className="tabular-nums">{formatMoney(note.amount, note.currency, locale)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      {canSeries || series.length > 0 ? (
        <section className="space-y-2 rounded-md border p-3">
          <h2 className="text-sm font-medium">{t("seriesTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("seriesHint")}</p>
          <ul className="space-y-2">
            {(series.length > 0 ? series : DOCUMENT_SERIES.map((seriesKey) => ({ seriesKey, prefix: "", padding: 4, nextNumber: "1", pendingPrefix: null, pendingFrom: null }))).map((row) => {
              const editable = DOCUMENT_SERIES.find((k) => k === row.seriesKey);
              const labelKey = `series.${row.seriesKey}` as "series.tax_invoice";
              const name = tSeries.has(labelKey) ? tSeries(labelKey) : row.seriesKey;
              return (
              // Keyed by what is saved: after a 1 April confirmation the inputs must not keep the old prefix.
              <li key={`${row.seriesKey}|${row.prefix}|${row.padding}`} className="space-y-1">
                <form
                  className="grid items-end gap-2 sm:grid-cols-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!canSeries || !editable) return;
                    const fd = new FormData(event.currentTarget);
                    startTransition(async () => {
                      const result = await setDocumentSeriesAction({
                        seriesKey: editable,
                        prefix: String(fd.get("prefix") ?? ""),
                        padding: Number(fd.get("padding") ?? 4),
                        expectedPrefix: row.prefix || undefined,
                      });
                      if (!result.ok) fail(result);
                      else {
                        setNotice(t("seriesSaved"));
                        router.refresh();
                      }
                    });
                  }}
                >
                  <fieldset disabled={pending || !canSeries || !editable} className="contents">
                    <p className="self-center text-sm">{name}</p>
                    <Input name="prefix" aria-label={`${name}: ${t("prefix")}`} defaultValue={row.prefix} className="min-h-11 font-mono" />
                    <Input name="padding" aria-label={`${name}: ${t("padding")}`} defaultValue={String(row.padding)} inputMode="numeric" className="min-h-11 tabular-nums" />
                    {canSeries && editable ? <Button type="submit" className="min-h-11" aria-label={`${t("saveSeries")}: ${name}`}>{t("saveSeries")}</Button> : <span className="self-center text-sm tabular-nums">{tSeries("nextNumber", { number: row.nextNumber })}</span>}
                  </fieldset>
                </form>
                {row.pendingPrefix ? (
                  <p className="text-xs tabular-nums text-muted-foreground">{t("seriesPending", { prefix: row.pendingPrefix, date: formatDate(row.pendingFrom, locale, timeZone) })}</p>
                ) : null}
              </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {canFx ? (
        <section className="space-y-2 rounded-md border p-3">
          <h2 className="text-sm font-medium">{t("fxTitle")}</h2>
          <ul className="text-sm">
            {rates.map((rate) => (
              <li key={rate.id} className="flex justify-between tabular-nums">
                <span>{rate.baseCurrency} → {rate.quoteCurrency}</span>
                <span>{rate.rate}</span>
              </li>
            ))}
          </ul>
          <form
            className="grid gap-2 sm:grid-cols-4"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const fd = new FormData(form);
              startTransition(async () => {
                const result = await createExchangeRateAction({
                  baseCurrency: String(fd.get("baseCurrency") ?? ""),
                  quoteCurrency: String(fd.get("quoteCurrency") ?? ""),
                  rate: String(fd.get("rate") ?? ""),
                });
                if (!result.ok) fail(result);
                else {
                  form.reset();
                  setNotice(t("rateSaved"));
                  router.refresh();
                }
              });
            }}
          >
            <fieldset disabled={pending} className="contents">
              <Input name="baseCurrency" aria-label={t("baseCurrency")} maxLength={3} required className="min-h-11 font-mono uppercase" />
              <Input name="quoteCurrency" aria-label={t("quoteCurrency")} maxLength={3} required className="min-h-11 font-mono uppercase" />
              <Input name="rate" aria-label={t("rate")} required inputMode="decimal" className="min-h-11 tabular-nums" />
              <Button type="submit" className="min-h-11">{t("addRate")}</Button>
            </fieldset>
          </form>
        </section>
      ) : null}

      {reminders && !invoice ? <OverdueRemindersSheet data={reminders} timeZone={timeZone} /> : null}
      {invoice ? (
        <InvoiceDrawer key={invoice.id} invoice={invoice} refundRegisters={refundRegisters} refunds={refunds} canRefund={canRefund} upi={upi} canManage={canManage} canEway={canEway} india={countryCode === "IN"} timeZone={timeZone} historySlot={historySlot} onClose={() => push({ invoiceId: undefined })} />
      ) : null}
    </div>
  );
}

function ExportPanel({ kinds }: { kinds: readonly ExportKind[] }) {
  const t = useTranslations("invoices");
  const [error, setError] = useState<string | null>(null);
  /** Marketplace documents the last file had to leave out. */
  const [omitted, setOmitted] = useState(0);
  const [busy, setBusy] = useState(false);

  async function download(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const query = new URLSearchParams();
    for (const [name, value] of new FormData(form)) query.set(name, String(value));
    setError(null);
    setOmitted(0);
    setBusy(true);
    try {
      const response = await fetch(`${form.getAttribute("action")}?${query.toString()}`);
      if (!response.ok) {
        const known = { 400: "exportBadRange", 413: "exportTooLarge", 422: "exportNoInrRate" } as const;
        setError(
          t(known[response.status as keyof typeof known] ?? "exportFailed", {
            number: decodeURIComponent(response.headers.get("x-document-number") ?? ""),
          })
        );
        return;
      }
      await saveResponse(response, "export");
      setOmitted(Number(response.headers.get("x-documents-without-tax-lines")) || 0);
    } catch (err) {
      console.warn("[invoices.export] download failed", err);
      setError(t("exportFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-4 rounded-md border p-3 lg:grid-cols-2">
      {error ? <Alert variant="destructive" className="lg:col-span-2">{error}</Alert> : null}
      {omitted > 0 ? (
        <Alert className="border-amber-600/40 tabular-nums text-amber-800 dark:text-amber-300 lg:col-span-2">{t("exportOmitted", { count: omitted })}</Alert>
      ) : null}
      <form className="space-y-2" action="/invoices/export" method="get" onSubmit={download}>
        <p className="text-sm font-medium">{t("csvExport")}</p>
        <NativeSelect name="kind" aria-label={t("kindLabel")} className="min-h-11" defaultValue="register">
          {kinds.map((kind) => <option key={kind} value={kind}>{t(`kind.${kind}`)}</option>)}
        </NativeSelect>
        <NativeSelect name="format" aria-label={t("formatLabel")} className="min-h-11" defaultValue="generic">
          {ACCOUNTING_FORMATS.map((format) => <option key={format} value={format}>{t(`format.${format}`)}</option>)}
        </NativeSelect>
        <Input name="from" type="date" required aria-label={t("from")} className="min-h-11 tabular-nums" />
        <Input name="to" type="date" required aria-label={t("to")} className="min-h-11 tabular-nums" />
        <Button type="submit" className="min-h-11" disabled={busy}>{t("downloadCsv")}</Button>
        {kinds.length > 1 ? <p className="text-xs text-muted-foreground">{t("gstrScope")}</p> : null}
      </form>
      <form className="space-y-2" action="/invoices/export/zip" method="get" onSubmit={download}>
        <p className="text-sm font-medium">{t("zipExport")}</p>
        <NativeSelect name="source" aria-label={t("sourceLabel")} className="min-h-11" defaultValue="all">
          <option value="all">{t("any")}</option>
          <option value="erp">{t("source.erp")}</option>
          <option value="marketplace">{t("source.marketplace")}</option>
        </NativeSelect>
        <Input name="from" type="date" required aria-label={t("from")} className="min-h-11 tabular-nums" />
        <Input name="to" type="date" required aria-label={t("to")} className="min-h-11 tabular-nums" />
        <Button type="submit" className="min-h-11" disabled={busy}>{t("downloadZip")}</Button>
      </form>
    </div>
  );
}

function DataTable<T>({ table, empty }: { table: ReturnType<typeof useReactTable<T>>; empty: string }) {
  return (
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
            <TableRow><TableCell colSpan={table.getAllColumns().length} className="h-24 text-center text-muted-foreground">{empty}</TableCell></TableRow>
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
  );
}
