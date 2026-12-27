"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { quoteSettingsSchema } from "@/lib/crm/schemas";
import { saveQuoteSettingsAction } from "@/app/(dashboard)/quotations/actions";
import { Pager } from "@/components/crm/pager";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { QuotationDrawer } from "@/components/quotations/quotation-drawer";
import { QuoteStatusBadges } from "@/components/quotations/quote-status";
import { isExpiring } from "@/components/quotations/quote-status";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import type { QuoteDetail, QuoteListItem, QuoteSettingsDto } from "@/lib/crm/dto";
import { QUOTE_STATUSES } from "@/lib/crm/schemas";
import { formatDateTime, formatMoney } from "@/lib/format";
import type { TaxCodeTable } from "@/lib/tax/rates";
import type { TransportSettingsDTO } from "@/lib/tax/transport-schemas";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import type { B2bAccountDto } from "@/lib/orders/dto";

function statusLabel(t: ReturnType<typeof useTranslations<"quotations">>, status: string): string {
  switch (status) {
    case "draft":
      return t("status.draft");
    case "pending_margin_approval":
      return t("status.pending_margin_approval");
    case "approved":
      return t("status.approved");
    case "sent":
      return t("status.sent");
    case "revision_requested":
      return t("status.revision_requested");
    case "accepted":
      return t("status.accepted");
    case "converted":
      return t("status.converted");
    case "cancelled":
      return t("status.cancelled");
    default:
      return status;
  }
}

export function QuotationsWorkbench({
  rows,
  total,
  page,
  pageSize,
  query,
  status,
  nowMs,
  timeZone,
  quote,
  openNew,
  preset,
  leads,
  accounts,
  priceLists,
  warehouses,
  taxProfiles,
  assignees,
  settings,
  baseCurrency,
  sandbox,
  canManage,
  canApprove,
  canConvert,
  canAssign,
  canOverrideTax,
  canSaveTaxOnItem,
  canSetUpTax,
  transport,
  canSettings,
  historySlot,
}: {
  rows: QuoteListItem[];
  total: number;
  page: number;
  pageSize: number;
  query: string;
  status?: string;
  nowMs: number;
  timeZone: string;
  quote: QuoteDetail | null;
  openNew: boolean;
  preset: { leadId?: string; accountId?: string; dealId?: string } | null;
  leads: { id: string; title: string; companyName: string | null; priceListId: string | null }[];
  accounts: B2bAccountDto[];
  priceLists: { id: string; name: string; currency: string }[];
  warehouses: WarehouseDTO[];
  taxProfiles: { id: string; name: string; isDefault: boolean; taxCodes: TaxCodeTable }[];
  assignees: { userId: string; name: string }[];
  settings: QuoteSettingsDto;
  baseCurrency: string | null;
  sandbox: boolean;
  canManage: boolean;
  canApprove: boolean;
  canConvert: boolean;
  canAssign: boolean;
  canOverrideTax: boolean;
  canSaveTaxOnItem: boolean;
  canSetUpTax: boolean;
  transport: TransportSettingsDTO | null;
  canSettings: boolean;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("quotations");
  const locale = useLocale();
  const push = useQueryPatch("/quotations");
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});
  const [banner, setBanner] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ id: string; revision: number; path: string } | null>(null);

  const columns = useMemo<ColumnDef<QuoteListItem>[]>(
    () => [
      {
        id: "number",
        header: t("colNumber"),
        enableHiding: false,
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ quotationId: row.original.id, new: undefined })}>
            {row.original.quoteNumber}
          </button>
        ),
      },
      { id: "revision", header: t("colRevision"), cell: ({ row }) => <span className="tabular-nums">{t("revision", { revision: row.original.revision })}</span> },
      { id: "buyer", header: t("colBuyer"), cell: ({ row }) => row.original.buyerName ?? "—" },
      {
        id: "status",
        header: t("colStatus"),
        cell: ({ row }) => (
          <QuoteStatusBadges
            status={row.original.status}
            expired={row.original.expired}
            expiring={isExpiring(row.original.expiresAt, row.original.expired, nowMs, row.original.status)}
            pending={row.original.requiresMarginApproval}
            statusLabel={statusLabel(t, row.original.status)}
            expiredLabel={t("expired")}
            expiringLabel={t("expiring")}
            pendingLabel={t("pendingApproval")}
          />
        ),
      },
      {
        id: "total",
        header: t("colTotal"),
        cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.grandTotal, row.original.currency, locale)}</span>,
      },
      { id: "assignee", header: t("colAssignee"), cell: ({ row }) => row.original.assigneeName ?? "—" },
      {
        id: "expires",
        header: t("colExpires"),
        cell: ({ row }) => (
          <time className="tabular-nums" dateTime={row.original.expiresAt ?? undefined}>
            {formatDateTime(row.original.expiresAt, locale, timeZone)}
          </time>
        ),
      },
      {
        id: "updated",
        header: t("colUpdated"),
        cell: ({ row }) => (
          <time className="tabular-nums" dateTime={row.original.updatedAt}>
            {formatDateTime(row.original.updatedAt, locale, timeZone)}
          </time>
        ),
      },
    ],
    [locale, nowMs, push, t, timeZone]
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
  });

  // A revoked or superseded link must not stay on offer.
  const issuedLink =
    issued && quote && issued.id === quote.id && issued.revision === quote.revision && quote.hasPublicLink ? issued.path : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => push({ new: "1", quotationId: undefined })}>
            {t("create")}
          </Button>
        ) : null}
      </div>
      {banner ? <Alert variant="success">{banner}</Alert> : null}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const fd = new FormData(event.currentTarget);
          push({ q: String(fd.get("q") ?? ""), status: String(fd.get("status") ?? ""), page: undefined });
        }}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="qt-q">{t("search")}</Label>
          <Input id="qt-q" name="q" defaultValue={query} className="min-h-11" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="qt-status">{t("statusFilter")}</Label>
          <NativeSelect id="qt-status" name="status" className="min-h-11" defaultValue={status ?? ""}>
            <option value="">{t("statusAll")}</option>
            {QUOTE_STATUSES.map((item) => (
              <option key={item} value={item}>
                {statusLabel(t, item)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <Button type="submit" className="min-h-11 cursor-pointer">{t("search")}</Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="min-h-11 cursor-pointer">{t("columns")}</Button>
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
              <TableRow>
                <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">{t("empty")}</TableCell>
              </TableRow>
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
      <Pager
        page={page}
        pageSize={pageSize}
        total={total}
        previous={t("previous")}
        next={t("next")}
        summary={t("resultCount", { from: total === 0 ? 0 : (page - 1) * pageSize + 1, to: Math.min(page * pageSize, total), total })}
        onPage={(nextPage) => push({ page: String(nextPage) })}
      />
      {canSettings ? <QuoteSettingsForm settings={settings} /> : null}
      {openNew || quote ? (
        <QuotationDrawer
          key={quote ? `${quote.id}:${quote.updatedAt}` : "new"}
          quote={openNew ? null : quote}
          preset={openNew ? preset : null}
          leads={leads}
          accounts={accounts}
          priceLists={priceLists}
          warehouses={warehouses}
          taxProfiles={taxProfiles}
          assignees={assignees}
          baseCurrency={baseCurrency}
          timeZone={timeZone}
          sandbox={sandbox}
          canManage={canManage}
          canApprove={canApprove}
          canConvert={canConvert}
          canAssign={canAssign}
          canOverrideTax={canOverrideTax}
          canSaveTaxOnItem={canSaveTaxOnItem}
          canSetUpTax={canSetUpTax}
          transport={transport}
          issuedLink={issuedLink}
          onIssued={(path) => { if (quote) setIssued({ id: quote.id, revision: quote.revision, path }); }}
          onBanner={setBanner}
          notice={banner}
          defaultReserve={settings.reserveOnAccept}
          historySlot={openNew ? null : historySlot}
          onClose={() => { setBanner(null); push({ quotationId: undefined, new: undefined, leadId: undefined, accountId: undefined, dealId: undefined }); }}
        />
      ) : null}
    </div>
  );
}

function QuoteSettingsForm({ settings }: { settings: QuoteSettingsDto }) {
  const t = useTranslations("quotations");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "quote-settings" });
  return (
    <ErrorForm form={fields}
      className="space-y-3 rounded-md border p-4"
      onSubmit={(event) => {
        event.preventDefault();
        const fd = new FormData(event.currentTarget);
        const input = {
          expectedUpdatedAt: settings.updatedAt ?? undefined,
          minMarginPct: String(fd.get("minMarginPct") ?? ""),
          validityDays: String(fd.get("validityDays") ?? ""),
          reserveOnAccept: fd.get("reserveOnAccept") === "on",
          defaultTerms: String(fd.get("defaultTerms") ?? ""),
        };
        if (!fields.validate(quoteSettingsSchema, input)) return;
        startTransition(async () => {
          const result = await saveQuoteSettingsAction(input);
          if (!result.ok) {
            setError(fields.report(result));
            return;
          }
          setError(null);
          fields.saved();
          router.refresh();
        });
      }}
    >
      <h2 className="text-sm font-medium">{t("settingsTitle")}</h2>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={pending}>
        <div className="space-y-1.5">
          <Label htmlFor="qs-margin">{t("minMargin")}</Label>
          <Input id="qs-margin" name="minMarginPct" inputMode="decimal" required defaultValue={settings.minMarginPct ?? ""} className="min-h-11 tabular-nums" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="qs-days">{t("validityDays")}</Label>
          <Input id="qs-days" name="validityDays" inputMode="numeric" required defaultValue={String(settings.validityDays)} className="min-h-11 tabular-nums" />
        </div>
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="qs-terms">{t("defaultTerms")}</Label>
          <Textarea id="qs-terms" name="defaultTerms" maxLength={4000} defaultValue={settings.defaultTerms ?? ""} />
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" name="reserveOnAccept" className="size-4" defaultChecked={settings.reserveOnAccept} />
          {t("reserveOnAccept")}
        </label>
        <Button type="submit" className="min-h-11 cursor-pointer">{pending ? tCommon("saving") : t("saveSettings")}</Button>
      </fieldset>
    </ErrorForm>
  );
}
