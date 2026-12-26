"use client";

import { Plus } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";

import { PickListCreateSheet, type PickLocation } from "@/components/logistics/pick-list-create-sheet";
import { PickListStatusBadge } from "@/components/logistics/pick-list-status-badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatNumber } from "@/lib/format";
import type { Paged } from "@/lib/logistics/dto";
import { PICK_LIST_STATUSES } from "@/lib/logistics/pick-list-core";
import type { PickListItem, ReadyOrder } from "@/lib/logistics/pick-pack-dto";

export function PickListsWorkbench({
  list,
  status,
  warehouseId,
  warehouses,
  create,
  timeZone,
}: {
  list: Paged<PickListItem>;
  status: string;
  warehouseId: string;
  warehouses: PickLocation[];
  /** The orders for a new pick list, while its drawer is open. */
  create: { warehouseId: string; orders: ReadyOrder[]; more: boolean } | null;
  timeZone: string;
}) {
  const t = useTranslations("pickLists");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const pageCount = Math.max(1, Math.ceil(list.total / list.pageSize));

  function push(patch: Record<string, string | undefined>) {
    const next = new URLSearchParams(searchParams.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    const qs = next.toString();
    router.push(qs ? `/logistics/pick-lists?${qs}` : "/logistics/pick-lists", { scroll: false });
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        <Button type="button" className="min-h-11 cursor-pointer" onClick={() => push({ new: "1" })}>
          <Plus className="size-4" aria-hidden="true" />
          {t("new")}
        </Button>
      </header>

      <div className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:max-w-xl">
        <div className="space-y-1.5">
          <Label htmlFor="pl-status">{t("statusLabel")}</Label>
          <NativeSelect id="pl-status" className="min-h-11" value={status} onChange={(e) => push({ status: e.target.value, page: undefined })}>
            <option value="">{t("any")}</option>
            {PICK_LIST_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="pl-wh">{t("location")}</Label>
          <NativeSelect id="pl-wh" className="min-h-11" value={warehouseId} onChange={(e) => push({ warehouseId: e.target.value, page: undefined })}>
            <option value="">{t("any")}</option>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
          </NativeSelect>
        </div>
      </div>

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("number")}</TableHead>
              <TableHead>{t("statusLabel")}</TableHead>
              <TableHead>{t("location")}</TableHead>
              <TableHead className="text-right">{t("orders")}</TableHead>
              <TableHead className="text-right">{t("items")}</TableHead>
              <TableHead className="text-right">{t("batches")}</TableHead>
              <TableHead>{t("created")}</TableHead>
              <TableHead>{t("closed")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.rows.length === 0 ? (
              <TableRow><TableCell colSpan={8} className="h-24 text-center text-muted-foreground">{t("empty")}</TableCell></TableRow>
            ) : (
              list.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <Link href={`/logistics/pick-lists/${r.id}`} className="inline-flex min-h-11 items-center whitespace-nowrap font-mono tabular-nums underline-offset-2 hover:underline">{r.number}</Link>
                  </TableCell>
                  <TableCell><PickListStatusBadge status={r.status} /></TableCell>
                  <TableCell className="whitespace-nowrap font-mono tabular-nums">{r.warehouseCode}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(r.orderCount, locale)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(r.itemCount, locale)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(r.batchCount, locale)}</TableCell>
                  <TableCell className="whitespace-nowrap text-xs tabular-nums">
                    {formatDateTime(r.createdAt, locale, timeZone)}
                    {r.createdBy ? <span className="block text-muted-foreground">{r.createdBy}</span> : null}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-xs tabular-nums">{formatDateTime(r.closedAt, locale, timeZone)}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm tabular-nums text-muted-foreground">{t("pageOf", { page: list.page, total: pageCount })}</span>
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={list.page <= 1} onClick={() => push({ page: String(list.page - 1) })}>{t("prev")}</Button>
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={list.page >= pageCount} onClick={() => push({ page: String(list.page + 1) })}>{t("next")}</Button>
        </div>
      </div>

      {create ? (
        <PickListCreateSheet
          key={create.warehouseId}
          orders={create.orders}
          more={create.more}
          preselect={false}
          locations={warehouses}
          location={create.warehouseId}
          onLocation={(id) => push({ from: id })}
          onClose={() => push({ new: undefined, from: undefined })}
        />
      ) : null}
    </div>
  );
}
