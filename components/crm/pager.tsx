"use client";

import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";

export function Pager({
  page,
  pageSize,
  total,
  previous,
  next,
  summary,
  onPage,
  rowsPerPage,
  onPageSize,
}: {
  page: number;
  pageSize: number;
  total: number;
  previous: string;
  next: string;
  summary: string;
  onPage: (page: number) => void;
  /** With both, the number of rows can be chosen here. */
  rowsPerPage?: string;
  onPageSize?: (size: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-muted-foreground tabular-nums">{summary}</p>
      <div className="flex flex-wrap items-center gap-2">
        {rowsPerPage && onPageSize ? (
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="whitespace-nowrap">{rowsPerPage}</span>
            <NativeSelect className="min-h-11 w-20 tabular-nums" value={pageSize} onChange={(e) => onPageSize(e.target.value)}>
              {[...new Set([25, 50, 100, pageSize])].sort((a, b) => a - b).map((size) => <option key={size} value={size}>{size}</option>)}
            </NativeSelect>
          </label>
        ) : null}
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          {previous}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 cursor-pointer"
          disabled={page * pageSize >= total}
          onClick={() => onPage(page + 1)}
        >
          {next}
        </Button>
      </div>
    </div>
  );
}
