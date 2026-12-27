"use client";

import { useLocale, useTranslations } from "next-intl";
import { useCallback } from "react";

import { Pager } from "@/components/crm/pager";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { QuickSearch } from "@/components/search/quick-search";
import { StatusBadge } from "@/components/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { formatDate, formatNumber } from "@/lib/format";
import type { ReceivingDetail, ReceivingListItem } from "@/lib/procurement/dto";

import { ReceivingDrawer } from "./receiving-drawer";

/**
 * Goods receiving for people who may not see what things cost. It has a list of its own (app.po_receiving_list) without prices, so it
 * only offers the search box: every filter of the purchase order list needs procurement.view.
 */
export function ReceivingWorkbench({ list, query, detail, canReceive, warehouses }: {
  list: { rows: ReceivingListItem[]; totalRows: number; page: number; pageSize: number };
  query: string;
  detail: ReceivingDetail | null;
  canReceive: boolean;
  warehouses: WarehouseDTO[];
}) {
  const t = useTranslations("procurement");
  const locale = useLocale();
  const tSearch = useTranslations("search");
  const push = useQueryPatch("/procurement");
  const search = useCallback((q: string, options: { replace: boolean }) => push({ q, page: undefined }, options), [push]);
  const { rows, totalRows, page, pageSize } = list;
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t("receivingTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("receivingSubtitle")}</p>
      </div>
      <QuickSearch label={t("search")} placeholder={t("poSearchHint")} value={query} onSearch={search} />
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              {(["poNumber", "supplier", "statusLabel", "warehouse", "lines", "unitsProgress", "expectedAt"] as const).map((key) => <TableHead key={key}>{t(key)}</TableHead>)}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow><TableCell colSpan={7} className="h-24 text-center text-muted-foreground">{t("emptyPos")}</TableCell></TableRow>
            ) : (
              rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <button type="button" className="min-h-11 cursor-pointer font-mono tabular-nums hover:underline" onClick={() => push({ poId: r.id })}>{r.poNumber}</button>
                  </TableCell>
                  <TableCell>{r.supplierName}</TableCell>
                  <TableCell><StatusBadge tone="info">{t(`poStatus.${r.status}` as "poStatus.sent")}</StatusBadge></TableCell>
                  <TableCell>{r.warehouseCode ?? "—"}</TableCell>
                  <TableCell className="tabular-nums">{r.lineCount}</TableCell>
                  <TableCell className="tabular-nums">{formatNumber(r.unitsReceived, locale)} / {formatNumber(r.unitsOrdered, locale)}</TableCell>
                  <TableCell><time className="tabular-nums" dateTime={r.expectedAt ?? undefined}>{formatDate(r.expectedAt, locale, "UTC")}</time></TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <Pager
        page={page} pageSize={pageSize} total={totalRows} previous={t("prevPage")} next={t("nextPage")}
        summary={t("resultCount", { from: totalRows === 0 ? 0 : (page - 1) * pageSize + 1, to: Math.min(page * pageSize, totalRows), total: totalRows })}
        onPage={(next) => push({ page: String(next) })}
        rowsPerPage={tSearch("rowsPerPage")} onPageSize={(size) => push({ pageSize: size, page: undefined })}
      />
      {detail ? <ReceivingDrawer key={detail.id} detail={detail} canReceive={canReceive} warehouses={warehouses} onClose={() => push({ poId: undefined })} /> : null}
    </div>
  );
}
