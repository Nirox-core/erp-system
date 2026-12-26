"use client";

import { flexRender, getCoreRowModel, useReactTable, type ColumnDef } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState, useTransition, type FormEvent } from "react";

import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatNumber } from "@/lib/format";
import {
  SECURITY_EVENT_CATEGORIES,
  SECURITY_EVENT_STATUSES,
  type PlatformSecurityEvent,
  type SecurityEvent,
  type SecuritySummary,
} from "@/lib/security/event-types";
import { cn } from "@/lib/utils";

import { SecurityEventDrawer } from "./security-event-drawer";
import { useSecurityEventLabels } from "./use-security-event-labels";

type Filters = { category?: string; status?: string; from?: string; to?: string; page: number; pageSize: number };
/** Only on /admin: events of all workspaces, or of none. */
type PlatformFilters = { tenantId?: string; unassigned: boolean };

const SUMMARY_KEYS = [
  "failedSignIns24h",
  "failedSignIns7d",
  "blockedSignIns24h",
  "blockedSignIns7d",
  "roleChanges7d",
  "keyChanges7d",
  "supportSessions7d",
] as const satisfies readonly (keyof SecuritySummary)[];
const STATUS_TONE = { success: "success", denied: "warning", failed: "danger" } as const;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type Event = SecurityEvent & Partial<Pick<PlatformSecurityEvent, "tenantId" | "tenantName">>;

/** The workspace page and the /admin page. Everything here was checked and filtered on the server. */
export function SecurityEventsBrowser({
  rows,
  totalRows,
  summary,
  filters,
  basePath,
  platform,
}: {
  rows: Event[];
  totalRows: number;
  summary: SecuritySummary;
  filters: Filters;
  basePath: "/settings/security-events" | "/admin/security-events";
  platform?: PlatformFilters;
}) {
  const t = useTranslations("securityEvents");
  const locale = useLocale();
  const router = useRouter();
  const labels = useSecurityEventLabels();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState<{ event: Event; opener: HTMLElement } | null>(null);
  const formKey = JSON.stringify([filters, platform]);
  const [failure, setFailure] = useState<{ field: "from" | "to" | "tenantId"; text: string; formKey: string } | null>(null);
  // Another view (a filter, a page, Back) has fresh fields, so an earlier complaint no longer applies.
  const error = failure?.formKey === formKey ? failure : null;
  const list = useRef<HTMLElement>(null);
  const moved = useRef(false);
  const onPlatform = platform !== undefined;
  const pageCount = Math.max(1, Math.ceil(totalRows / filters.pageSize));
  const filtered = Boolean(filters.category || filters.status || filters.from || filters.to || platform?.tenantId || platform?.unassigned);

  // The new list resets the form and with it the pressed button: carry on at the results instead of the top of the page.
  useEffect(() => {
    if (pending || !moved.current) return;
    moved.current = false;
    list.current?.focus();
  }, [pending]);

  /** The address holds every filter, so a view can be shared, reloaded and reached with Back. */
  function show(next: Partial<Filters & PlatformFilters>) {
    const all = { ...filters, ...platform, ...next };
    const query = new URLSearchParams();
    for (const key of ["category", "status", "from", "to", "tenantId"] as const) if (all[key]) query.set(key, all[key]);
    if (all.unassigned) query.set("unassigned", "true");
    if (all.pageSize !== 25) query.set("pageSize", String(all.pageSize));
    if (all.page > 1) query.set("page", String(all.page));
    const search = query.toString();
    moved.current = true;
    startTransition(() => router.push(search ? `${basePath}?${search}` : basePath, { scroll: false }));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = event.currentTarget;
    const form = new FormData(fields);
    const text = (name: string) => String(form.get(name) ?? "").trim() || undefined;
    const from = text("from");
    const to = text("to");
    const tenantId = text("tenantId");
    const refuse = (field: "from" | "to" | "tenantId", message: string) => {
      setFailure({ field, text: message, formKey });
      fields.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus();
    };
    // A half-typed date arrives as an empty one.
    for (const field of ["from", "to"] as const) {
      if (fields.querySelector<HTMLInputElement>(`[name="${field}"]`)?.validity.badInput) return refuse(field, t("filters.dateInvalid"));
    }
    if (from && to && from > to) return refuse("to", t("filters.datesReversed"));
    if (tenantId && !UUID.test(tenantId)) return refuse("tenantId", t("filters.tenantIdInvalid"));
    if (tenantId && form.has("unassigned")) return refuse("tenantId", t("filters.tenantIdUnassigned"));
    setFailure(null);
    show({ category: text("category"), status: text("status"), from, to, page: 1, ...(onPlatform ? { tenantId, unassigned: form.has("unassigned") } : {}) });
  }

  function clear() {
    setFailure(null);
    show({ category: undefined, status: undefined, from: undefined, to: undefined, page: 1, ...(onPlatform ? { tenantId: undefined, unassigned: false } : {}) });
  }

  const columns = useMemo<ColumnDef<Event>[]>(
    () => [
      {
        accessorKey: "createdAt",
        header: t("columns.when"),
        cell: ({ row }) => (
          <time className="block min-w-20 tabular-nums sm:whitespace-nowrap text-muted-foreground" dateTime={row.original.createdAt}>
            {formatDateTime(row.original.createdAt, locale, "UTC")}
          </time>
        ),
      },
      {
        accessorKey: "action",
        header: t("columns.event"),
        cell: ({ row }) => (
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={(e) => setOpen({ event: row.original, opener: e.currentTarget })}
            className="flex min-h-11 w-full min-w-44 cursor-pointer flex-col items-start justify-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="font-medium underline-offset-4 hover:underline">{labels.action(row.original.action)}</span>
            <span className="text-xs text-muted-foreground">
              {/* On a phone the status column is out of view. */}
              <span className="sm:hidden">{t(`status.${row.original.status}`)} · </span>
              {labels.category(row.original.category)}
              {row.original.details.reference ? <span className="break-all tabular-nums"> · {row.original.details.reference}</span> : null}
              {/* Who was changed; who did it has a column of its own. */}
              {row.original.actorEmail && row.original.accountEmail ? <span className="break-all"> · {row.original.accountEmail}</span> : null}
            </span>
          </button>
        ),
      },
      {
        accessorKey: "status",
        header: t("columns.status"),
        cell: ({ row }) => <StatusBadge tone={STATUS_TONE[row.original.status]}>{t(`status.${row.original.status}`)}</StatusBadge>,
      },
      ...(onPlatform
        ? [
            {
              accessorKey: "tenantName",
              header: t("columns.workspace"),
              cell: ({ row }) =>
                row.original.tenantId ? (
                  <span className="block max-w-44 truncate" title={row.original.tenantName ?? undefined}>
                    {row.original.tenantName ?? row.original.tenantId}
                  </span>
                ) : (
                  <span className="whitespace-nowrap text-muted-foreground">{t("noWorkspace")}</span>
                ),
            } satisfies ColumnDef<Event>,
          ]
        : []),
      {
        id: "person",
        header: t("columns.person"),
        cell: ({ row }) => {
          const person = labels.person(row.original);
          return (
            <span className="block max-w-56 truncate" title={person}>
              {person}
            </span>
          );
        },
      },
      {
        accessorKey: "ip",
        header: t("columns.ip"),
        cell: ({ row }) => <span className="whitespace-nowrap font-mono text-xs tabular-nums">{row.original.ip ?? "—"}</span>,
      },
    ],
    [t, locale, labels, onPlatform]
  );
  const table = useReactTable({
    data: rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.id,
    manualPagination: true,
    rowCount: totalRows,
  });

  return (
    <div className="space-y-6">
      <section aria-labelledby="security-summary" className="space-y-2">
        <h2 id="security-summary" className="sr-only">
          {t("summaryTitle")}
        </h2>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-7">
          {SUMMARY_KEYS.map((key) => (
            <div key={key} className="flex flex-col justify-between gap-2 rounded-md border p-3 max-sm:last:col-span-2">
              <dt className="text-xs text-muted-foreground">{t(`summary.${key}`)}</dt>
              <dd className="text-2xl font-semibold tabular-nums tracking-tight">{formatNumber(summary[key], locale)}</dd>
            </div>
          ))}
        </dl>
        <p className="text-xs text-muted-foreground">{t(onPlatform ? "summaryNotePlatform" : "summaryNote")}</p>
      </section>

      {/* Keyed by the address, so Back and "Clear" also reset the fields. */}
      <form
        key={formKey}
        onSubmit={submit}
        noValidate
        aria-label={t("filters.label")}
        className="grid grid-cols-1 items-start gap-3 min-[360px]:grid-cols-2 lg:grid-cols-4"
      >
        <div className="space-y-1">
          <Label htmlFor="sec-category">{t("filters.category")}</Label>
          <NativeSelect id="sec-category" name="category" defaultValue={filters.category ?? ""} className="h-11">
            <option value="">{t("filters.allCategories")}</option>
            {SECURITY_EVENT_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {t(`category.${c}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="sec-status">{t("filters.status")}</Label>
          <NativeSelect id="sec-status" name="status" defaultValue={filters.status ?? ""} className="h-11">
            <option value="">{t("filters.allStatuses")}</option>
            {SECURITY_EVENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`status.${s}`)}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="min-w-0 space-y-1">
          <Label htmlFor="sec-from">{t("filters.from")}</Label>
          <Input
            id="sec-from"
            name="from"
            type="date"
            defaultValue={filters.from ?? ""}
            aria-invalid={error?.field === "from"}
            aria-describedby={error?.field === "from" ? "sec-error" : undefined}
            className="h-11 tabular-nums"
          />
        </div>
        <div className="min-w-0 space-y-1">
          <Label htmlFor="sec-to">{t("filters.to")}</Label>
          <Input
            id="sec-to"
            name="to"
            type="date"
            defaultValue={filters.to ?? ""}
            aria-invalid={error?.field === "to"}
            aria-describedby={error?.field === "to" ? "sec-error" : undefined}
            className="h-11 tabular-nums"
          />
        </div>
        {platform ? (
          <>
            <div className="col-span-full space-y-1 lg:col-span-2">
              <Label htmlFor="sec-tenant">{t("filters.tenantId")}</Label>
              <Input
                id="sec-tenant"
                name="tenantId"
                defaultValue={platform.tenantId ?? ""}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={error?.field === "tenantId"}
                aria-describedby={error?.field === "tenantId" ? "sec-error" : undefined}
                className="h-11 font-mono tabular-nums"
              />
            </div>
            <label className="col-span-full flex min-h-11 cursor-pointer items-center gap-3 text-sm lg:col-span-2 lg:mt-6">
              <input type="checkbox" name="unassigned" value="true" defaultChecked={platform.unassigned} className="size-5 shrink-0 cursor-pointer accent-primary" />
              {t("filters.unassigned")}
            </label>
          </>
        ) : null}
        <div className="col-span-full flex flex-wrap items-center gap-2">
          <Button type="submit" className="min-h-11" disabled={pending}>
            {t("filters.apply")}
          </Button>
          {filtered ? (
            <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={clear}>
              {t("filters.clear")}
            </Button>
          ) : null}
          {error ? (
            <p id="sec-error" role="alert" className="text-sm text-destructive">
              {error.text}
            </p>
          ) : null}
        </div>
      </form>

      <section
        ref={list}
        tabIndex={-1}
        aria-label={t("listLabel")}
        aria-busy={pending}
        className={cn("scroll-mt-20 space-y-3 transition-opacity focus:outline-none", pending && "opacity-60")}
      >
        <p className="text-sm tabular-nums text-muted-foreground" role="status">
          {t("count", { count: totalRows })}
        </p>
        {rows.length === 0 ? (
          <div className="space-y-3 rounded-md border px-4 py-12 text-center">
            <p className="font-medium">{t(filters.page > 1 ? "emptyPage" : filtered ? "emptyFiltered" : "empty")}</p>
            <p className="text-sm text-muted-foreground">{t(filters.page > 1 ? "emptyPageHint" : filtered ? "emptyFilteredHint" : "emptyHint")}</p>
            {filters.page > 1 ? (
              <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => show({ page: 1 })}>
                {t("firstPage")}
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <div className="overflow-hidden rounded-md border">
              <Table>
                <TableHeader>
                  {table.getHeaderGroups().map((group) => (
                    <TableRow key={group.id}>
                      {group.headers.map((header) => (
                        <TableHead key={header.id} scope="col" className="whitespace-nowrap px-3">
                          {flexRender(header.column.columnDef.header, header.getContext())}
                        </TableHead>
                      ))}
                    </TableRow>
                  ))}
                </TableHeader>
                <TableBody>
                  {table.getRowModel().rows.map((row) => (
                    <TableRow key={row.id}>
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id} className="px-3 py-1">
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <nav aria-label={t("pages")} className="flex items-center justify-end gap-3">
              <Button type="button" variant="outline" className="min-h-11" disabled={pending || filters.page <= 1} onClick={() => show({ page: filters.page - 1 })}>
                {t("previous")}
              </Button>
              <span className="text-sm tabular-nums">{t("pageOf", { page: filters.page, total: pageCount })}</span>
              <Button type="button" variant="outline" className="min-h-11" disabled={pending || filters.page >= pageCount} onClick={() => show({ page: filters.page + 1 })}>
                {t("next")}
              </Button>
            </nav>
          </>
        )}
      </section>

      {open ? (
        <SecurityEventDrawer key={open.event.id} event={open.event} opener={open.opener} statusTone={STATUS_TONE[open.event.status]} onClose={() => setOpen(null)} />
      ) : null}
    </div>
  );
}
