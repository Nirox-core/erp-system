"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useMemo } from "react";

import { accountTags, leadTags, type DirectoryRow, type DirectoryTag, type PartySnapshot } from "@/components/crm/directory-model";
import { Pager } from "@/components/crm/pager";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { ColumnsMenu, ListPager, ListTable, useListTable } from "@/components/search/list-table";
import { QuickSearch } from "@/components/search/quick-search";
import { useListSearch } from "@/components/search/use-list-search";
import { StatusBadge } from "@/components/status-badge";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { SearchPanel } from "@/components/ui/search-panel";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { LeadDto } from "@/lib/crm/dto";
import { formatDateTime, formatMoney } from "@/lib/format";
import type { B2bAccountDto } from "@/lib/orders/dto";
import type { ListPage } from "@/lib/search/page";

type Person = { userId: string; name: string };
type Common = { assignees: Person[]; nowMs: number; timeZone: string };

/** Sources the lead form offers. Others (imports, "vip") can be typed in. */
const LEAD_SOURCES = ["whatsapp", "walk_in", "phone", "website", "referral", "trade_show"] as const;
const TYPED = ["source"];
const LEAD_STATUS = { new: "leadNew", contacted: "leadContacted", qualified: "leadQualified", unqualified: "leadUnqualified", converted: "leadConverted", lost: "leadLost" } as const;
const TAG = { vip: "tagVip", wholesale_tier_a: "tagWholesale", inactive_45: "tagInactive" } as const satisfies Record<DirectoryTag, string>;
const LEAD_SORTS = { name: "title", company: "companyName", created: "createdAt" };
const ACCOUNT_SORTS = { name: "name", outstanding: "outstanding" };
const leadId = (row: LeadDto) => row.id;
const accountId = (row: B2bAccountDto) => row.id;
const byPerson = (assignees: Person[]) => assignees.map((p) => ({ value: p.userId, label: p.name }));

function Tags({ tags }: { tags: DirectoryTag[] }) {
  const t = useTranslations("crm");
  if (!tags.length) return "—";
  return (
    <span className="inline-flex flex-wrap gap-1">
      {tags.map((tag) => <StatusBadge key={tag} tone={tag === "inactive_45" ? "warning" : "info"}>{t(TAG[tag])}</StatusBadge>)}
    </span>
  );
}
function When({ at, timeZone }: { at: string; timeZone: string }) {
  const locale = useLocale();
  return <time className="whitespace-nowrap tabular-nums" dateTime={at}>{formatDateTime(at, locale, timeZone)}</time>;
}
function NameButton({ name, onOpen }: { name: string; onOpen: () => void }) {
  return <button type="button" className="min-h-11 cursor-pointer text-left hover:underline" onClick={onOpen}>{name}</button>;
}

const LEADS = { segment: "lead" };
export function LeadsTable({ list, assignees, nowMs, timeZone }: Common & { list: ListPage<LeadDto> }) {
  const t = useTranslations("crm");
  const tSource = useTranslations("search.value.leadSource");
  const search = useListSearch(list, LEADS);
  const { patch } = search;
  const options = useMemo(
    () => ({ assignee: byPerson(assignees), source: LEAD_SOURCES.map((s) => ({ value: s, label: tSource(s) })) }),
    [assignees, tSource]
  );
  const columns = useMemo<ColumnDef<LeadDto>[]>(
    () => [
      {
        id: "name", header: t("colName"), enableHiding: false,
        cell: ({ row }) => <NameButton name={row.original.title} onOpen={() => patch({ lead: row.original.id, account: undefined, party: undefined, new: undefined })} />,
      },
      { id: "company", header: t("colCompany"), cell: ({ row }) => row.original.companyName ?? "—" },
      { id: "source", header: t("colSourceLead"), cell: ({ row: { original: { source } } }) => (source && tSource.has(source as "phone") ? tSource(source as "phone") : source || "—") },
      { id: "assignee", header: t("colAssignee"), cell: ({ row }) => row.original.assigneeName ?? "—" },
      { id: "status", header: t("colStatus"), cell: ({ row: { original: { status } } }) => (status in LEAD_STATUS ? t(LEAD_STATUS[status as "new"]) : status) },
      { id: "tags", header: t("colTags"), cell: ({ row }) => <Tags tags={leadTags(row.original, nowMs)} /> },
      { id: "created", header: t("colCreated"), cell: ({ row }) => <When at={row.original.createdAt} timeZone={timeZone} /> },
      { id: "updated", header: t("colUpdated"), cell: ({ row }) => <When at={row.original.updatedAt} timeZone={timeZone} /> },
    ],
    [nowMs, patch, t, tSource, timeZone]
  );
  const table = useListTable({ list, search, options, columns, rowId: leadId, sorts: LEAD_SORTS });
  return (
    <>
      <SearchPanel search={search} options={options} label={t("search")} typed={TYPED} />
      <ColumnsMenu table={table.table} />
      <ListTable state={table} empty={t("empty")} />
      <ListPager list={list} search={search} />
    </>
  );
}

const ACCOUNTS = { segment: "b2b" };
export function AccountsTable({ list, assignees, nowMs, timeZone, baseCurrency }: Common & { list: ListPage<B2bAccountDto>; baseCurrency: string | null }) {
  const t = useTranslations("crm");
  const locale = useLocale();
  const search = useListSearch(list, ACCOUNTS);
  const { patch } = search;
  const options = useMemo(() => ({ assignee: byPerson(assignees), currency: baseCurrency ? [{ value: baseCurrency, label: baseCurrency }] : [] }), [assignees, baseCurrency]);
  const columns = useMemo<ColumnDef<B2bAccountDto>[]>(
    () => [
      {
        id: "name", header: t("colName"), enableHiding: false,
        cell: ({ row }) => <NameButton name={row.original.name} onOpen={() => patch({ account: row.original.id, lead: undefined, party: undefined, new: undefined })} />,
      },
      { id: "company", header: t("colCompany"), cell: ({ row }) => row.original.legalName ?? "—" },
      { id: "phone", header: t("colPhone"), cell: ({ row }) => <span className="tabular-nums">{row.original.phone ?? "—"}</span> },
      { id: "email", header: t("colEmail"), cell: ({ row }) => row.original.email ?? "—" },
      { id: "tier", header: t("colTier"), cell: ({ row }) => row.original.wholesaleTier || "—" },
      // Always in the base currency (app.b2b_outstanding).
      { id: "outstanding", header: t("colOutstanding"), cell: ({ row }) => <span className="tabular-nums">{baseCurrency ? formatMoney(row.original.outstanding, baseCurrency, locale) : "—"}</span> },
      { id: "status", header: t("colStatus"), cell: ({ row }) => (row.original.creditHold ? <StatusBadge tone="danger">{t("creditHold")}</StatusBadge> : "—") },
      { id: "assignee", header: t("colAssignee"), cell: ({ row }) => assignees.find((p) => p.userId === row.original.assignedUserId)?.name ?? "—" },
      { id: "tags", header: t("colTags"), cell: ({ row }) => <Tags tags={accountTags(row.original, nowMs)} /> },
      { id: "updated", header: t("colUpdated"), cell: ({ row }) => <When at={row.original.updatedAt} timeZone={timeZone} /> },
    ],
    [assignees, baseCurrency, locale, nowMs, patch, t, timeZone]
  );
  const table = useListTable({ list, search, options, columns, rowId: accountId, sorts: ACCOUNT_SORTS });
  return (
    <>
      <SearchPanel search={search} options={options} label={t("search")} typed={CURRENCY} />
      <ColumnsMenu table={table.table} />
      <ListTable state={table} empty={t("empty")} />
      <ListPager list={list} search={search} />
    </>
  );
}
const CURRENCY = ["currency"];

export type PartyList = { rows: DirectoryRow[]; total: number; page: number; pageSize: number; kind: PartySnapshot["kind"] | null; query: string; truncated: boolean };

/** Buyers of recent orders who are neither: they have no record of their own, so there is nothing to group or save. */
export function PartiesTable({ list, timeZone }: { list: PartyList; timeZone: string }) {
  const t = useTranslations("crm");
  const locale = useLocale();
  const tSearch = useTranslations("search");
  const push = useQueryPatch("/crm");
  const search = useCallback((q: string, options: { replace: boolean }) => push({ q, segment: list.kind ?? "party", page: undefined }, options), [list.kind, push]);
  return (
    <>
      <p className="text-sm text-muted-foreground">{t("partyListHint")}</p>
      {list.truncated ? <p className="text-sm text-muted-foreground">{t("truncated")}</p> : null}
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-60"><QuickSearch label={t("search")} value={list.query} onSearch={search} /></div>
        <div className="space-y-1.5">
          <Label htmlFor="crm-party-kind">{t("partyKind")}</Label>
          <NativeSelect id="crm-party-kind" className="min-h-11" value={list.kind ?? "party"} onChange={(e) => push({ segment: e.target.value, page: undefined })}>
            <option value="party">{t("partyKindAll")}</option>
            <option value="walk_in">{t("kindWalkIn")}</option>
            <option value="direct">{t("kindDirect")}</option>
          </NativeSelect>
        </div>
      </div>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>{(["colName", "colKind", "colTags", "colLatest", "colUpdated"] as const).map((key) => <TableHead key={key}>{t(key)}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {list.rows.length === 0 ? (
              <TableRow><TableCell colSpan={5} className="h-24 text-center text-muted-foreground">{t("empty")}</TableCell></TableRow>
            ) : (
              list.rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell><NameButton name={row.name} onOpen={() => push({ party: row.id, lead: undefined, account: undefined, new: undefined })} /></TableCell>
                  <TableCell>{t(row.kind === "walk_in" ? "kindWalkIn" : "kindDirect")}</TableCell>
                  <TableCell><Tags tags={row.tags} /></TableCell>
                  <TableCell className="tabular-nums">{formatMoney(row.latestTotal, row.latestCurrency, locale)}</TableCell>
                  <TableCell><When at={row.updatedAt} timeZone={timeZone} /></TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      <Pager
        page={list.page} pageSize={list.pageSize} total={list.total} previous={t("previous")} next={t("next")}
        summary={t("resultCount", { from: list.total === 0 ? 0 : (list.page - 1) * list.pageSize + 1, to: Math.min(list.page * list.pageSize, list.total), total: list.total })}
        onPage={(page) => push({ page: String(page) })}
        rowsPerPage={tSearch("rowsPerPage")} onPageSize={(size) => push({ pageSize: size, page: undefined })}
      />
    </>
  );
}
