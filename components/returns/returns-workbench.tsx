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
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { channelKey } from "@/lib/i18n-keys";
import type { ClaimDto, Page, ReturnListItem } from "@/lib/returns/dto";
import { CLAIM_STATUSES, RETURN_RESOLUTIONS, RETURN_SOURCES, RETURN_STATUSES } from "@/lib/returns/schemas";
import { cn } from "@/lib/utils";

import { ClaimStatusBadge, ReturnStatusBadge } from "./return-badges";
import { CreateReturnSheet, type CreateReturnData } from "./create-return-sheet";
import { ReturnDrawer, type ReturnDrawerProps } from "./return-drawer";

export type ReturnsFilters = { q?: string; status?: string; source?: string; resolution?: string };

export function ReturnsWorkbench({
  view,
  canCreate,
  canViewClaims,
  filters,
  timeZone,
  create,
  detail,
}: {
  view: { tab: "requests"; list: Page<ReturnListItem> } | { tab: "claims"; list: Page<ClaimDto> };
  canCreate: boolean;
  canViewClaims: boolean;
  filters: ReturnsFilters;
  timeZone: string;
  create: CreateReturnData | null;
  detail: Omit<ReturnDrawerProps, "timeZone" | "onClose"> | null;
}) {
  const t = useTranslations("returns");
  const patch = useQueryPatch("/returns");
  const { list, tab } = view;
  const clear = { q: undefined, status: undefined, source: undefined, resolution: undefined, page: undefined };
  const open = (returnId: string) => patch({ returnId, new: undefined });

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canCreate ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => patch({ new: "1", returnId: undefined })}>
            <Plus className="size-4" aria-hidden="true" />
            {t("new")}
          </Button>
        ) : null}
      </header>

      {canViewClaims ? (
        <nav aria-label={t("tabs")} className="flex flex-wrap gap-2 border-b pb-3">
          {(["requests", "claims"] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-current={tab === key ? "page" : undefined}
              className={cn(
                "inline-flex min-h-11 cursor-pointer items-center rounded-md border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                tab === key ? "border-border bg-muted text-foreground" : "border-transparent text-muted-foreground hover:bg-accent"
              )}
              onClick={() => patch({ ...clear, tab: key === "claims" ? "claims" : undefined })}
            >
              {t(key === "claims" ? "tabClaims" : "tabRequests")}
            </button>
          ))}
        </nav>
      ) : null}

      <form
        key={JSON.stringify([tab, filters])}
        className="grid gap-3 rounded-md border p-3 sm:grid-cols-2 lg:grid-cols-5 lg:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          const value = (name: string) => String(fd.get(name) ?? "").trim() || undefined;
          patch({ q: value("q"), status: value("status"), source: value("source"), resolution: value("resolution"), page: undefined });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="ret-q">{t("search")}</Label>
          <Input id="ret-q" name="q" defaultValue={filters.q ?? ""} maxLength={120} autoComplete="off" className="min-h-11" placeholder={t(tab === "claims" ? "claimSearchHint" : "searchHint")} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="ret-status">{t("statusLabel")}</Label>
          <NativeSelect id="ret-status" name="status" defaultValue={filters.status ?? ""} className="min-h-11">
            <option value="">{t("any")}</option>
            {tab === "claims"
              ? CLAIM_STATUSES.map((s) => <option key={s} value={s}>{t(`claim.status.${s}`)}</option>)
              : RETURN_STATUSES.map((s) => <option key={s} value={s}>{t(`status.${s}`)}</option>)}
          </NativeSelect>
        </div>
        {tab === "requests" ? (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="ret-source">{t("sourceLabel")}</Label>
              <NativeSelect id="ret-source" name="source" defaultValue={filters.source ?? ""} className="min-h-11">
                <option value="">{t("any")}</option>
                {RETURN_SOURCES.map((s) => <option key={s} value={s}>{t(`source.${s}`)}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-resolution">{t("resolutionLabel")}</Label>
              <NativeSelect id="ret-resolution" name="resolution" defaultValue={filters.resolution ?? ""} className="min-h-11">
                <option value="">{t("any")}</option>
                {RETURN_RESOLUTIONS.map((r) => <option key={r} value={r}>{t(`resolution.${r}`)}</option>)}
              </NativeSelect>
            </div>
          </>
        ) : null}
        <Button type="submit" variant="outline" className="min-h-11 cursor-pointer">{t("apply")}</Button>
      </form>

      {view.tab === "claims" ? <ClaimsTable rows={view.list.rows} timeZone={timeZone} onOpen={open} /> : <RequestsTable rows={view.list.rows} timeZone={timeZone} onOpen={open} />}

      <Pager
        page={list.page}
        pageSize={list.pageSize}
        total={list.totalRows}
        previous={t("prev")}
        next={t("next")}
        summary={t("resultCount", {
          from: list.totalRows === 0 ? 0 : (list.page - 1) * list.pageSize + 1,
          to: Math.min(list.page * list.pageSize, list.totalRows),
          total: list.totalRows,
        })}
        onPage={(page) => patch({ page: String(page) })}
      />

      {create ? <CreateReturnSheet data={create} timeZone={timeZone} onClose={() => patch({ new: undefined, orderId: undefined, orderQ: undefined })} /> : null}
      {detail ? <ReturnDrawer key={detail.detail.id} {...detail} timeZone={timeZone} onClose={() => patch({ returnId: undefined })} /> : null}
    </div>
  );
}

const linkClass =
  "inline-flex min-h-11 cursor-pointer items-center whitespace-nowrap font-mono tabular-nums underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function RequestsTable({ rows, timeZone, onOpen }: { rows: ReturnListItem[]; timeZone: string; onOpen: (id: string) => void }) {
  const t = useTranslations("returns");
  const locale = useLocale();
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("number")}</TableHead>
            <TableHead>{t("statusLabel")}</TableHead>
            <TableHead>{t("order")}</TableHead>
            <TableHead>{t("customer")}</TableHead>
            <TableHead>{t("sourceLabel")}</TableHead>
            <TableHead>{t("resolutionLabel")}</TableHead>
            <TableHead className="text-right">{t("units")}</TableHead>
            <TableHead>{t("opened")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow><TableCell colSpan={8} className="h-24 text-center text-muted-foreground">{t("empty")}</TableCell></TableRow>
          ) : (
            rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell><button type="button" className={linkClass} onClick={() => onOpen(r.id)}>{r.returnNumber}</button></TableCell>
                <TableCell><ReturnStatusBadge status={r.status} /></TableCell>
                <TableCell className="whitespace-nowrap font-mono tabular-nums">{r.orderRef ?? "—"}</TableCell>
                <TableCell className="max-w-48 truncate">{r.customerName ?? "—"}</TableCell>
                <TableCell className="whitespace-nowrap">{t(`source.${r.source}`)}</TableCell>
                <TableCell className="whitespace-nowrap">{r.resolution ? t(`resolution.${r.resolution}`) : "—"}</TableCell>
                <TableCell className="whitespace-nowrap text-right tabular-nums">{formatNumber(r.unitsReceived, locale)} / {formatNumber(r.unitsRequested, locale)}</TableCell>
                <TableCell className="whitespace-nowrap tabular-nums"><time dateTime={r.createdAt}>{formatDate(r.createdAt, locale, timeZone)}</time></TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function ClaimsTable({ rows, timeZone, onOpen }: { rows: ClaimDto[]; timeZone: string; onOpen: (returnId: string) => void }) {
  const t = useTranslations("returns");
  const tChannels = useTranslations("channels");
  const locale = useLocale();
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("claim.list.return")}</TableHead>
            <TableHead>{t("claim.list.claim")}</TableHead>
            <TableHead>{t("statusLabel")}</TableHead>
            <TableHead>{t("channel")}</TableHead>
            <TableHead>{t("order")}</TableHead>
            <TableHead className="text-right">{t("claim.list.amount")}</TableHead>
            <TableHead className="text-right">{t("claim.list.paid")}</TableHead>
            <TableHead>{t("opened")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 ? (
            <TableRow><TableCell colSpan={8} className="h-24 text-center text-muted-foreground">{t("emptyClaims")}</TableCell></TableRow>
          ) : (
            rows.map((c) => (
              <TableRow key={c.id}>
                <TableCell><button type="button" className={linkClass} onClick={() => onOpen(c.returnRequestId)}>{c.returnNumber}</button></TableCell>
                <TableCell className="whitespace-nowrap font-mono tabular-nums">{c.claimReference ?? "—"}</TableCell>
                <TableCell><ClaimStatusBadge status={c.status} /></TableCell>
                <TableCell className="whitespace-nowrap">{tChannels(channelKey(c.channel))}</TableCell>
                <TableCell className="whitespace-nowrap font-mono tabular-nums">{c.orderRef ?? "—"}</TableCell>
                <TableCell className="whitespace-nowrap text-right tabular-nums">{formatMoney(c.claimedAmount, c.currency, locale)}</TableCell>
                <TableCell className="whitespace-nowrap text-right tabular-nums">{c.reimbursedAmount === null ? "—" : formatMoney(c.reimbursedAmount, c.currency, locale)}</TableCell>
                <TableCell className="whitespace-nowrap tabular-nums"><time dateTime={c.createdAt}>{formatDate(c.createdAt, locale, timeZone)}</time></TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}
