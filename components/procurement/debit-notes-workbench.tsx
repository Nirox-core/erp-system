"use client";

import { Plus } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";

import { Pager } from "@/components/crm/pager";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, formatMoney } from "@/lib/format";
import type { Page, SupplierReturnDetail, SupplierReturnListItem } from "@/lib/procurement/dto";
import { SUPPLIER_RETURN_STATUSES } from "@/lib/procurement/schemas";

import { DebitNoteCreateSheet, type CreateDebitNoteData } from "./debit-note-create-sheet";
import { DebitNoteDrawer } from "./debit-note-drawer";
import { DebitNoteStatusBadge } from "./debit-note-status-badge";

export function DebitNotesWorkbench({
  list,
  filters,
  canManage,
  timeZone,
  create,
  detail,
  historySlot,
}: {
  list: Page<SupplierReturnListItem>;
  filters: { q?: string; status?: string };
  canManage: boolean;
  timeZone: string;
  create: CreateDebitNoteData | null;
  detail: SupplierReturnDetail | null;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("debitNotes");
  const locale = useLocale();
  const patch = useQueryPatch("/procurement/debit-notes");
  const closeCreate = { new: undefined, forSupplier: undefined, forPo: undefined };

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => patch({ ...closeCreate, new: "1", debitNoteId: undefined })}>
            <Plus className="size-4" aria-hidden="true" />
            {t("new")}
          </Button>
        ) : null}
      </header>

      <form
        key={JSON.stringify(filters)}
        className="grid gap-3 rounded-md border p-3 sm:grid-cols-3 sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          patch({ q: String(fd.get("q") ?? "").trim() || undefined, status: String(fd.get("status") ?? "") || undefined, page: undefined });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="dn-q">{t("search")}</Label>
          <Input id="dn-q" name="q" defaultValue={filters.q ?? ""} maxLength={120} autoComplete="off" className="min-h-11" placeholder={t("searchHint")} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="dn-status">{t("statusLabel")}</Label>
          <NativeSelect id="dn-status" name="status" defaultValue={filters.status ?? ""} className="min-h-11">
            <option value="">{t("any")}</option>
            {SUPPLIER_RETURN_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
          </NativeSelect>
        </div>
        <Button type="submit" variant="outline" className="min-h-11 cursor-pointer">{t("apply")}</Button>
      </form>

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("number")}</TableHead>
              <TableHead>{t("statusLabel")}</TableHead>
              <TableHead>{t("supplier")}</TableHead>
              <TableHead>{t("po")}</TableHead>
              <TableHead>{t("warehouse")}</TableHead>
              <TableHead>{t("reasonLabel")}</TableHead>
              <TableHead className="text-right">{t("total")}</TableHead>
              <TableHead>{t("created")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.rows.length === 0 ? (
              <TableRow><TableCell colSpan={8} className="h-24 text-center text-muted-foreground">{t("empty")}</TableCell></TableRow>
            ) : (
              list.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <button type="button" className="inline-flex min-h-11 cursor-pointer items-center whitespace-nowrap font-mono tabular-nums underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" onClick={() => patch({ ...closeCreate, debitNoteId: r.id })}>
                      {r.debitNoteNumber ?? t("draftNumber")}
                    </button>
                  </TableCell>
                  <TableCell><DebitNoteStatusBadge status={r.status} /></TableCell>
                  <TableCell className="max-w-48 truncate">{r.supplierName}</TableCell>
                  <TableCell className="whitespace-nowrap font-mono tabular-nums">{r.poNumber ?? "—"}</TableCell>
                  <TableCell className="whitespace-nowrap font-mono tabular-nums">{r.warehouseCode ?? "—"}</TableCell>
                  <TableCell className="whitespace-nowrap">{t(`reason.${r.reason}`)}</TableCell>
                  <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(r.grandTotal, r.currency, locale)}</TableCell>
                  <TableCell className="whitespace-nowrap tabular-nums"><time dateTime={r.createdAt}>{formatDate(r.createdAt, locale, timeZone)}</time></TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <Pager
        page={list.page}
        pageSize={list.pageSize}
        total={list.totalRows}
        previous={t("prev")}
        next={t("next")}
        summary={t("resultCount", { from: list.totalRows === 0 ? 0 : (list.page - 1) * list.pageSize + 1, to: Math.min(list.page * list.pageSize, list.totalRows), total: list.totalRows })}
        onPage={(page) => patch({ page: String(page) })}
      />

      {create ? (
        <DebitNoteCreateSheet
          data={create}
          onChoose={(choice) => patch({ forSupplier: choice.supplierId || undefined, forPo: choice.poId || undefined })}
          onSaved={(id) => patch({ ...closeCreate, debitNoteId: id })}
          onClose={() => patch(closeCreate)}
        />
      ) : null}
      {detail ? <DebitNoteDrawer key={detail.id} detail={detail} canManage={canManage} timeZone={timeZone} historySlot={historySlot} onClose={() => patch({ debitNoteId: undefined })} /> : null}
    </div>
  );
}
