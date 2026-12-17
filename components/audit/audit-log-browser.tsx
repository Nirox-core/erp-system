"use client";

import * as React from "react";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";

import type { AuditLogFilters, AuditLogRow } from "@/lib/audit/query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const timeFormat = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return timeFormat.format(date);
}

function DiffTable({
  before,
  after,
}: {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}) {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  if (keys.length === 0) {
    return <p className="text-sm text-muted-foreground">No field changes recorded.</p>;
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <h3 className="mb-2 text-sm font-medium">Before</h3>
        <dl className="space-y-2">
          {keys.map((key) => (
            <div key={key} className="rounded-md border border-border p-2">
              <dt className="text-xs text-muted-foreground">{key}</dt>
              <dd className="break-words font-mono text-sm tabular-nums">
                {JSON.stringify(before[key] ?? null)}
              </dd>
            </div>
          ))}
        </dl>
      </div>
      <div>
        <h3 className="mb-2 text-sm font-medium">After</h3>
        <dl className="space-y-2">
          {keys.map((key) => (
            <div key={key} className="rounded-md border border-border p-2">
              <dt className="text-xs text-muted-foreground">{key}</dt>
              <dd className="break-words font-mono text-sm tabular-nums">
                {JSON.stringify(after[key] ?? null)}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}

function statusVariant(status: string): "outline" | "destructive" | "secondary" {
  if (status === "failed" || status === "denied") return "destructive";
  if (status === "success") return "secondary";
  return "outline";
}

export function AuditLogBrowser({
  rows,
  canExport,
  filters,
  capped,
}: {
  rows: AuditLogRow[];
  canExport: boolean;
  filters: AuditLogFilters;
  capped: boolean;
}) {
  const [sorting, setSorting] = React.useState<SortingState>([
    { id: "createdAt", desc: true },
  ]);
  const [open, setOpen] = React.useState<AuditLogRow | null>(null);

  const columns = React.useMemo<ColumnDef<AuditLogRow>[]>(
    () => [
      {
        accessorKey: "createdAt",
        header: "When",
        cell: ({ row }) => (
          <time className="tabular-nums" dateTime={row.original.createdAt}>
            {formatWhen(row.original.createdAt)}
          </time>
        ),
      },
      { accessorKey: "action", header: "Action" },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) => (
          <Badge variant={statusVariant(row.original.status)}>{row.original.status}</Badge>
        ),
      },
      {
        id: "entity",
        header: "Entity",
        accessorFn: (row) => row.entityId ?? row.entityType,
        cell: ({ row }) => (
          <span className="tabular-nums">
            {row.original.entityType}
            {row.original.entityId ? ` ${row.original.entityId}` : ""}
          </span>
        ),
      },
      {
        accessorKey: "summary",
        header: "Summary",
        cell: ({ row }) => (
          <span className="line-clamp-2">{row.original.summary ?? "—"}</span>
        ),
      },
    ],
    []
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <div className="space-y-4">
      <form
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
        method="get"
        action="/settings/audit-log"
      >
        <label className="space-y-1 text-sm">
          <span>From</span>
          <Input name="from" type="date" defaultValue={filters.from ?? ""} className="min-h-11" />
        </label>
        <label className="space-y-1 text-sm">
          <span>To</span>
          <Input name="to" type="date" defaultValue={filters.to ?? ""} className="min-h-11" />
        </label>
        <label className="space-y-1 text-sm">
          <span>Actor</span>
          <Input name="actor" placeholder="User id" defaultValue={filters.actor ?? ""} className="min-h-11 tabular-nums" />
        </label>
        <label className="space-y-1 text-sm">
          <span>Action</span>
          <Input name="action" placeholder="invoice.voided" defaultValue={filters.action ?? ""} className="min-h-11" />
        </label>
        <label className="space-y-1 text-sm">
          <span>Entity id</span>
          <Input name="entityId" defaultValue={filters.entityId ?? ""} className="min-h-11 tabular-nums" />
        </label>
        <label className="space-y-1 text-sm">
          <span>Status</span>
          <select
            name="status"
            className="flex min-h-11 w-full rounded-md border border-input bg-background px-3 text-sm"
            defaultValue={filters.status ?? ""}
          >
            <option value="">Any</option>
            <option value="success">Success</option>
            <option value="denied">Denied</option>
            <option value="failed">Failed</option>
          </select>
        </label>
        <label className="space-y-1 text-sm sm:col-span-2">
          <span>Search summary</span>
          <Input name="q" defaultValue={filters.q ?? ""} className="min-h-11" />
        </label>
        <div className="flex items-end gap-2">
          <Button type="submit" className="min-h-11 cursor-pointer">
            Apply filters
          </Button>
          {canExport ? (
            <Button type="submit" formAction="/settings/audit-log/export" formMethod="get" variant="outline" className="min-h-11 cursor-pointer">
              Export CSV
            </Button>
          ) : null}
        </div>
      </form>

      {capped ? (
        <p className="text-sm text-muted-foreground" role="status">
          Showing the latest 200 entries. Older rows are not on this page.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground tabular-nums">{rows.length} entries</p>
      )}

      <Table>
        <TableHeader>
          {table.getHeaderGroups().map((group) => (
            <TableRow key={group.id}>
              {group.headers.map((header) => (
                <TableHead key={header.id}>
                  {header.isPlaceholder ? null : (
                    <button
                      type="button"
                      className="inline-flex min-h-11 min-w-20 cursor-pointer items-center gap-1 whitespace-nowrap font-medium"
                      onClick={header.column.getToggleSortingHandler()}
                      aria-label={`Sort by ${String(header.column.columnDef.header)}`}
                    >
                      {flexRender(header.column.columnDef.header, header.getContext())}
                      <span aria-hidden="true" className="inline-block w-3 text-xs text-muted-foreground">
                        {header.column.getIsSorted() === "asc"
                          ? "↑"
                          : header.column.getIsSorted() === "desc"
                            ? "↓"
                            : ""}
                      </span>
                    </button>
                  )}
                </TableHead>
              ))}
              <TableHead>Details</TableHead>
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {table.getRowModel().rows.length === 0 ? (
            <TableRow>
              <TableCell colSpan={6} className="text-muted-foreground">
                No action log entries match these filters.
              </TableCell>
            </TableRow>
          ) : (
            table.getRowModel().rows.map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
                <TableCell>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 cursor-pointer"
                    onClick={() => setOpen(row.original)}
                  >
                    View
                  </Button>
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>

      <Sheet open={open !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
          {open ? (
            <>
              {/* Close button is 44px at right-4 inside p-6, so the header needs ~36px clearance. */}
              <SheetHeader className="pr-10">
                <SheetTitle className="break-all tabular-nums">{open.action}</SheetTitle>
                <SheetDescription>
                  <time className="tabular-nums" dateTime={open.createdAt}>
                    {formatWhen(open.createdAt)}
                  </time>
                  {" · "}
                  {open.status}
                  {open.actorUserId ? (
                    <span className="tabular-nums">{` · ${open.actorUserId}`}</span>
                  ) : null}
                </SheetDescription>
              </SheetHeader>
              <p className="mt-4 text-sm">{open.summary}</p>
              <div className="mt-4">
                <DiffTable before={open.oldValues} after={open.newValues} />
              </div>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
