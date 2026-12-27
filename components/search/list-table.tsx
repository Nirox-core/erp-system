"use client";

import { flexRender, getCoreRowModel, useReactTable, type ColumnDef, type Row, type Table as TableModel, type VisibilityState } from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronRight, ChevronsUpDown, Columns3, Loader2 } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatMoney } from "@/lib/format";
import type { SearchGroup } from "@/lib/search/engine";
import type { ListPage } from "@/lib/search/page";
import { nextSort } from "@/lib/search/ui";
import { cn } from "@/lib/utils";

import { GROUP_PAGE, pathKey, useGroupParts, type GroupPath } from "./use-group-parts";
import type { ListSearch } from "./use-list-search";
import { useSearchLabels, type SearchOptions } from "./use-search-labels";

const NO_OPTIONS: SearchOptions = {};

type Input<T> = {
  list: ListPage<T>;
  search: ListSearch;
  options?: SearchOptions;
  columns: ColumnDef<T>[];
  rowId: (row: T) => string;
  /** Column id -> the sort of the list behind it. The others can't be sorted. */
  sorts?: Readonly<Record<string, string>>;
  /** Columns that start hidden, unless the list is sorted by them. */
  hidden?: readonly string[];
  selectable?: boolean;
};

/** The table of a list: its page of rows, or its groups with the rows of the opened ones. */
export function useListTable<T>({ list, search, options = NO_OPTIONS, columns, rowId, sorts = {}, hidden = [], selectable = true }: Input<T>) {
  const [rowSelection, setRowSelection] = useState<Record<string, boolean>>({});
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(() =>
    Object.fromEntries(hidden.filter((id) => list.search.sort?.by !== sorts[id]).map((id) => [id, false]))
  );
  const groups = useGroupParts(list);
  const data = useMemo(() => {
    if (!list.groups) return list.rows;
    // A row that moved to another group between two reads would otherwise be there twice.
    return [...new Map(Object.values(groups.parts).flatMap((part) => part.rows.map((row) => [rowId(row), row] as const))).values()];
  }, [list, groups.parts, rowId]);
  const table = useReactTable({
    data,
    columns,
    state: { rowSelection, columnVisibility },
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    getRowId: rowId,
    enableRowSelection: selectable,
  });
  return { list, search, options, sorts, rowId, table, groups, selected: table.getSelectedRowModel().rows.map((row) => row.original), clearSelection: () => setRowSelection({}) };
}
export type ListTableState<T> = ReturnType<typeof useListTable<T>>;

export function ColumnsMenu<T>({ table }: { table: TableModel<T> }) {
  const t = useTranslations("search");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer"><Columns3 aria-hidden="true" />{t("columns")}</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {table.getAllLeafColumns().filter((column) => column.getCanHide() && typeof column.columnDef.header === "string").map((column) => (
          <DropdownMenuCheckboxItem key={column.id} checked={column.getIsVisible()} onCheckedChange={(on) => column.toggleVisibility(on === true)} onSelect={(e) => e.preventDefault()}>
            {String(column.columnDef.header)}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SortHead<T>({ state, by, children }: { state: ListTableState<T>; by: string | undefined; children: ReactNode }) {
  const { search } = state;
  const now = search.state.sort ?? search.def.defaultSort;
  if (!by || !search.def.sorts[by]) return <TableHead>{children}</TableHead>;
  const on = now.by === by;
  const Icon = !on ? ChevronsUpDown : now.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <TableHead aria-sort={on ? (now.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        className={cn("-mx-2 inline-flex min-h-11 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", on && "text-foreground")}
        onClick={() => search.apply({ ...search.state, sort: nextSort(search.def, search.state, by) })}
      >
        {children}
        <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", !on && "opacity-50")} />
      </button>
    </TableHead>
  );
}

type TableProps<T> = {
  state: ListTableState<T>;
  empty: ReactNode;
  /** The whole row opens something; the row still needs a button that does the same for the keyboard. */
  onRowClick?: (row: T) => void;
  className?: string;
};

export function ListTable<T>({ state, empty, onRowClick, className }: TableProps<T>) {
  const { list, search, sorts, table } = state;
  const width = table.getVisibleLeafColumns().length;
  const line = (row: Row<T>) => (
    <TableRow key={row.id} data-state={row.getIsSelected() ? "selected" : undefined} className={onRowClick && "cursor-pointer"} onClick={onRowClick && (() => onRowClick(row.original))}>
      {row.getVisibleCells().map((cell) => <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>)}
    </TableRow>
  );
  const nothing = list.groups ? list.groups.groups.length === 0 : list.rows.length === 0;
  return (
    <div className={cn("overflow-x-auto rounded-md border transition-opacity motion-reduce:transition-none", search.pending && "opacity-60", className)} aria-busy={search.pending}>
      <Table>
        <TableHeader>
          {table.getHeaderGroups().map((group) => (
            <TableRow key={group.id}>
              {group.headers.map((header) => (
                <SortHead key={header.id} state={state} by={sorts[header.column.id]}>{header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}</SortHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {nothing ? (
            <TableRow><TableCell colSpan={width} className="h-24 text-center text-muted-foreground">{empty}</TableCell></TableRow>
          ) : list.groups ? (
            list.groups.groups.map((group) => <GroupRows key={pathKey([group.key])} state={state} group={group} path={[group.key]} width={width} line={line} />)
          ) : (
            table.getRowModel().rows.map(line)
          )}
        </TableBody>
      </Table>
    </div>
  );
}

type GroupProps<T> = { state: ListTableState<T>; group: SearchGroup; path: GroupPath; width: number; line: (row: Row<T>) => ReactNode };

function GroupRows<T>({ state, group, path, width, line }: GroupProps<T>) {
  const t = useTranslations("search");
  const locale = useLocale();
  const { list, search, options, table, rowId, groups } = state;
  const labels = useSearchLabels(search.listKey, search.view, options);
  const level = path.length - 1;
  const last = path.length === list.search.groupBy.length;
  const key = pathKey(path);
  const part = groups.parts[key];
  const indent = { paddingLeft: `${0.5 + level * 1.5}rem` };
  const byId = table.getRowModel().rowsById;
  const more = groups.more[key];
  const subGroups = [...(group.subGroups ?? []), ...(more?.groups ?? [])];
  const left = (group.subGroupCount ?? 0) - subGroups.length;

  return (
    <>
      <TableRow className="bg-muted/40 hover:bg-muted/60" data-group={level + 1}>
        <TableCell colSpan={width} className="p-0">
          <button
            type="button" aria-expanded={!!part} style={indent}
            className="sticky left-0 flex min-h-11 max-w-[calc(100vw-2rem)] cursor-pointer flex-wrap items-center gap-x-3 pr-3 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => groups.toggle(path, last)}
          >
            <ChevronRight aria-hidden="true" className={cn("size-4 shrink-0 transition-transform motion-reduce:transition-none", part && "rotate-90")} />
            <span className="font-medium">{labels.groupKey(list.search.groupBy[level]!, group.key, group.label)}</span>
            <span className="text-xs tabular-nums text-muted-foreground">{t("groupRows", { count: group.count })}</span>
            {group.totalAmount !== undefined && group.currency ? <span className="text-sm tabular-nums">{formatMoney(group.totalAmount, group.currency, locale)}</span> : null}
          </button>
        </TableCell>
      </TableRow>
      {part && !last ? subGroups.map((sub) => <GroupRows key={pathKey([group.key, sub.key])} state={state} group={sub} path={[...path, sub.key]} width={width} line={line} />) : null}
      {part && !last && (left > 0 || more?.error) ? (
        <Note width={width} level={level + 1}>
          {more?.error ? <span role="alert" className="text-destructive">{t("groupFailed")} {more.error}</span> : null}
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer sm:min-h-8" disabled={more?.loading} onClick={() => void groups.loadMore(group.key)}>{t("moreGroups", { left })}</Button>
        </Note>
      ) : null}
      {part && last ? (
        <>
          {part.rows.map((row) => {
            const model = byId[rowId(row)];
            return model ? line(model) : null;
          })}
          {part.loading && !part.rows.length ? (
            <Note width={width} level={level + 1}><span role="status" className="flex items-center gap-2"><Loader2 aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />{t("loadingRows")}</span></Note>
          ) : null}
          {part.error ? (
            <Note width={width} level={level + 1}>
              <span role="alert" className="text-destructive">{t("groupFailed")} {part.error}</span>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer sm:min-h-8" onClick={() => groups.open(path, part.page)}>{t("retry")}</Button>
            </Note>
          ) : null}
          {!part.loading && !part.error && !part.rows.length ? <Note width={width} level={level + 1}>{t("groupEmpty")}</Note> : null}
          {part.total > GROUP_PAGE && part.rows.length ? (
            <Note width={width} level={level + 1}>
              <span className="tabular-nums">{t("resultCount", { from: (part.page - 1) * GROUP_PAGE + 1, to: Math.min(part.page * GROUP_PAGE, part.total), total: part.total })}</span>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer sm:min-h-8" disabled={part.loading || part.page <= 1} onClick={() => groups.open(path, part.page - 1)}>{t("previous")}</Button>
              <Button type="button" variant="outline" className="min-h-11 cursor-pointer sm:min-h-8" disabled={part.loading || part.page * GROUP_PAGE >= part.total} onClick={() => groups.open(path, part.page + 1)}>{t("next")}</Button>
            </Note>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function Note({ width, level, children }: { width: number; level: number; children: ReactNode }) {
  return (
    <TableRow>
      <TableCell colSpan={width} style={{ paddingLeft: `${0.5 + level * 1.5}rem` }}>
        <div className="sticky left-0 flex max-w-[calc(100vw-4rem)] flex-wrap items-center gap-3 text-sm text-muted-foreground">{children}</div>
      </TableCell>
    </TableRow>
  );
}

const PAGE_SIZES = [25, 50, 100] as const;

/** Under the table: what is shown, rows per page, and the pages. Grouped, it pages through the groups. */
export function ListPager({ list, search, sizes = PAGE_SIZES }: { list: ListPage<unknown>; search: ListSearch; sizes?: readonly number[] }) {
  const t = useTranslations("search");
  const { page, pageSize, groups } = list;
  const count = groups ? groups.groupCount : list.total;
  const choices = sizes.includes(pageSize) ? sizes : [...sizes, pageSize].sort((a, b) => a - b);
  const first = Math.min((page - 1) * pageSize + 1, count);
  return (
    <nav aria-label={t("pages")} className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm tabular-nums text-muted-foreground" aria-live="polite">
        {groups ? t("groupCount", { groups: groups.groupCount, total: list.total }) : t("resultCount", { from: first, to: Math.min(page * pageSize, count), total: count })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="whitespace-nowrap">{t("rowsPerPage")}</span>
          <NativeSelect className="min-h-11 w-20 tabular-nums" value={pageSize} onChange={(e) => search.patch({ pageSize: e.target.value, page: undefined })}>
            {choices.map((size) => <option key={size} value={size}>{size}</option>)}
          </NativeSelect>
        </label>
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={search.pending || page <= 1} onClick={() => search.patch({ page: String(page - 1) })}>{t("previous")}</Button>
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={search.pending || page * pageSize >= count} onClick={() => search.patch({ page: String(page + 1) })}>{t("next")}</Button>
      </div>
    </nav>
  );
}
