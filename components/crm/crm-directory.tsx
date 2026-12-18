"use client";

import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type VisibilityState,
} from "@tanstack/react-table";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useMemo, useState } from "react";

import { Pager } from "@/components/crm/pager";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import type { DirectoryKind, DirectoryRow, DirectoryTag } from "@/components/crm/directory-model";
import { Customer360Drawer } from "@/components/crm/customer-360-drawer";
import type { PartySnapshot } from "@/components/crm/directory-model";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ActivityDto, Customer360, PriceListDto } from "@/lib/crm/dto";
import { formatDateTime, formatMoney } from "@/lib/format";

function kindLabel(t: ReturnType<typeof useTranslations<"crm">>, kind: DirectoryKind): string {
  switch (kind) {
    case "lead":
      return t("kindLead");
    case "b2b":
      return t("kindB2b");
    case "walk_in":
      return t("kindWalkIn");
    case "direct":
      return t("kindDirect");
  }
}

function tagLabel(t: ReturnType<typeof useTranslations<"crm">>, tag: DirectoryTag): string {
  switch (tag) {
    case "vip":
      return t("tagVip");
    case "wholesale_tier_a":
      return t("tagWholesale");
    case "inactive_45":
      return t("tagInactive");
  }
}

function statusLabel(t: ReturnType<typeof useTranslations<"crm">>, status: string | null): string {
  switch (status) {
    case null:
      return "—";
    case "new":
      return t("leadNew");
    case "contacted":
      return t("leadContacted");
    case "qualified":
      return t("leadQualified");
    case "unqualified":
      return t("leadUnqualified");
    case "converted":
      return t("leadConverted");
    case "lost":
      return t("leadLost");
    case "credit_hold":
      return t("creditHold");
    default:
      return status;
  }
}

export function CrmDirectory({
  rows,
  total,
  page,
  pageSize,
  query,
  segment,
  tag,
  assignee,
  assignees,
  truncated,
  followUps,
  profile,
  party,
  openNew,
  priceLists,
  canManage,
  canAssign,
  nowMs,
  timeZone,
  historySlot,
}: {
  rows: DirectoryRow[];
  total: number;
  page: number;
  pageSize: number;
  query: string;
  segment?: DirectoryKind;
  tag?: DirectoryTag;
  assignee?: string;
  assignees: { userId: string; name: string }[];
  truncated: boolean;
  followUps: ActivityDto[];
  profile: Customer360 | null;
  party: PartySnapshot | null;
  openNew: boolean;
  priceLists: Pick<PriceListDto, "id" | "name" | "currency">[];
  canManage: boolean;
  canAssign: boolean;
  nowMs: number;
  timeZone: string;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("crm");
  const locale = useLocale();
  const push = useQueryPatch("/crm");
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({});

  const openRow = useCallback(
    (row: DirectoryRow) => {
      if (row.leadId) push({ lead: row.leadId, account: undefined, party: undefined, new: undefined });
      else if (row.b2bAccountId) push({ account: row.b2bAccountId, lead: undefined, party: undefined, new: undefined });
      else push({ party: row.id, lead: undefined, account: undefined, new: undefined });
    },
    [push]
  );

  const columns = useMemo<ColumnDef<DirectoryRow>[]>(
    () => [
      {
        id: "name",
        header: t("colName"),
        enableHiding: false,
        cell: ({ row }) => (
          <button type="button" className="min-h-11 cursor-pointer text-left hover:underline" onClick={() => openRow(row.original)}>
            {row.original.name}
          </button>
        ),
      },
      { id: "kind", header: t("colKind"), cell: ({ row }) => kindLabel(t, row.original.kind) },
      { id: "company", header: t("colCompany"), cell: ({ row }) => row.original.company ?? "—" },
      { id: "phone", header: t("colPhone"), cell: ({ row }) => <span className="tabular-nums">{row.original.phone ?? "—"}</span> },
      { id: "email", header: t("colEmail"), cell: ({ row }) => row.original.email ?? "—" },
      { id: "assignee", header: t("colAssignee"), cell: ({ row }) => row.original.assigneeName ?? "—" },
      { id: "status", header: t("colStatus"), cell: ({ row }) => statusLabel(t, row.original.status) },
      {
        id: "tags",
        header: t("colTags"),
        cell: ({ row }) => (
          <span className="inline-flex flex-wrap gap-1">
            {row.original.tags.length === 0
              ? "—"
              : row.original.tags.map((item) => (
                  <StatusBadge key={item} tone={item === "inactive_45" ? "warning" : "info"}>
                    {tagLabel(t, item)}
                  </StatusBadge>
                ))}
          </span>
        ),
      },
      {
        id: "latest",
        header: t("colLatest"),
        cell: ({ row }) => <span className="tabular-nums">{formatMoney(row.original.latestTotal, row.original.latestCurrency, locale)}</span>,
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
    [locale, openRow, t, timeZone]
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
  });

  const drawerMode = openNew ? "create" : party ? "party" : profile ? "profile" : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => push({ new: "1", lead: undefined, account: undefined, party: undefined })}>
            {t("createLead")}
          </Button>
        ) : null}
      </div>

      {followUps.length > 0 ? (
        <section className="rounded-md border p-3" aria-label={t("followUps")}>
          <h2 className="text-sm font-medium">{t("followUps")}</h2>
          <ul className="mt-2 space-y-1 text-sm">
            {followUps.slice(0, 5).map((item) => (
              <li key={item.id} className="flex flex-wrap justify-between gap-2">
                <span>{item.subject || item.notes}</span>
                <time className="tabular-nums text-muted-foreground" dateTime={item.dueAt ?? undefined}>
                  {formatDateTime(item.dueAt, locale, timeZone)}
                </time>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <p className="text-sm text-muted-foreground">{t("followUpEmpty")}</p>
      )}

      {truncated ? <p className="text-sm text-muted-foreground">{t("truncated")}</p> : null}

      <form
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5"
        onSubmit={(event) => {
          event.preventDefault();
          const fd = new FormData(event.currentTarget);
          push({
            q: String(fd.get("q") ?? ""),
            segment: String(fd.get("segment") ?? ""),
            tag: String(fd.get("tag") ?? ""),
            assignee: String(fd.get("assignee") ?? ""),
            page: undefined,
          });
        }}
      >
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="crm-q">{t("search")}</Label>
          <Input id="crm-q" name="q" defaultValue={query} className="min-h-11" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="crm-segment">{t("segment")}</Label>
          <NativeSelect id="crm-segment" name="segment" className="min-h-11" defaultValue={segment ?? ""}>
            <option value="">{t("segmentAll")}</option>
            <option value="lead">{t("kindLead")}</option>
            <option value="b2b">{t("kindB2b")}</option>
            <option value="walk_in">{t("kindWalkIn")}</option>
            <option value="direct">{t("kindDirect")}</option>
          </NativeSelect>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="crm-tag">{t("tag")}</Label>
          <NativeSelect id="crm-tag" name="tag" className="min-h-11" defaultValue={tag ?? ""}>
            <option value="">{t("tagAll")}</option>
            <option value="vip">{t("tagVip")}</option>
            <option value="wholesale_tier_a">{t("tagWholesale")}</option>
            <option value="inactive_45">{t("tagInactive")}</option>
          </NativeSelect>
        </div>
        {assignees.length > 0 ? (
          <div className="space-y-1.5">
            <Label htmlFor="crm-assignee">{t("assignee")}</Label>
            <NativeSelect id="crm-assignee" name="assignee" className="min-h-11" defaultValue={assignee ?? ""}>
              <option value="">{t("assigneeAll")}</option>
              {assignees.map((person) => (
                <option key={person.userId} value={person.userId}>
                  {person.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        ) : null}
        <div className="flex items-end gap-2">
          <Button type="submit" className="min-h-11 cursor-pointer">
            {t("search")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer">
                {t("columns")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {table
                .getAllColumns()
                .filter((column) => column.getCanHide())
                .map((column) => (
                  <DropdownMenuItem
                    key={column.id}
                    onSelect={(event) => {
                      event.preventDefault();
                      column.toggleVisibility();
                    }}
                  >
                    {String(column.columnDef.header)}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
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
                <TableCell colSpan={columns.length} className="h-24 text-center text-muted-foreground">
                  {t("empty")}
                </TableCell>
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
      <Pager
        page={page}
        pageSize={pageSize}
        total={total}
        previous={t("previous")}
        next={t("next")}
        summary={t("resultCount", {
          from: total === 0 ? 0 : (page - 1) * pageSize + 1,
          to: Math.min(page * pageSize, total),
          total,
        })}
        onPage={(nextPage) => push({ page: String(nextPage) })}
      />

      {drawerMode ? (
        <Customer360Drawer
          key={profile?.lead?.id ?? profile?.account?.id ?? party?.id ?? "new"}
          mode={drawerMode}
          profile={drawerMode === "profile" ? profile : null}
          party={drawerMode === "party" ? party : null}
          priceLists={priceLists}
          canManage={canManage}
          nowMs={nowMs}
          timeZone={timeZone}
          historySlot={historySlot}
          assignees={assignees}
          canAssign={canAssign}
          onClose={() => push({ lead: undefined, account: undefined, party: undefined, new: undefined })}
        />
      ) : null}
    </div>
  );
}
