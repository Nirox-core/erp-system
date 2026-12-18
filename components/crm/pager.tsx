"use client";

import { Button } from "@/components/ui/button";

export function Pager({
  page,
  pageSize,
  total,
  previous,
  next,
  summary,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  previous: string;
  next: string;
  summary: string;
  onPage: (page: number) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-muted-foreground tabular-nums">{summary}</p>
      <div className="flex gap-2">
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
