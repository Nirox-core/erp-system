"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime } from "@/lib/format";
import type { PlatformAuditRow } from "@/lib/platform/dto";

export function AuditWorkbench({
  rows,
  totalRows,
  filters,
}: {
  rows: PlatformAuditRow[];
  totalRows: number;
  filters: { tenantId?: string; actionPrefix?: string; page: number; pageSize: number };
}) {
  const t = useTranslations("admin");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/admin/audit?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  const pageCount = Math.max(1, Math.ceil(totalRows / filters.pageSize));

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t("auditTitle")}</h2>
        <p className="text-sm text-muted-foreground">{t("auditSubtitle")}</p>
      </div>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({
            tenantId: String(fd.get("tenantId") ?? "") || undefined,
            actionPrefix: String(fd.get("actionPrefix") ?? "") || undefined,
            page: "1",
          });
        }}
      >
        <div className="space-y-1">
          <Label htmlFor="aud-tenant">{t("tenantIdFilter")}</Label>
          <Input id="aud-tenant" name="tenantId" key={filters.tenantId ?? ""} defaultValue={filters.tenantId ?? ""} className="min-h-11 font-mono" placeholder="uuid" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="aud-action">{t("actionPrefix")}</Label>
          <Input id="aud-action" name="actionPrefix" key={filters.actionPrefix ?? ""} defaultValue={filters.actionPrefix ?? ""} className="min-h-11 font-mono" placeholder="admin." />
        </div>
        <Button type="submit" variant="outline" className="min-h-11">
          {t("applyFilters")}
        </Button>
      </form>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("when")}</TableHead>
              <TableHead>{t("action")}</TableHead>
              <TableHead>{t("tenant")}</TableHead>
              <TableHead>{t("actor")}</TableHead>
              <TableHead>{t("summary")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="whitespace-nowrap tabular-nums text-muted-foreground">{formatDateTime(row.createdAt, locale)}</TableCell>
                <TableCell className="font-mono text-xs">{row.action}</TableCell>
                <TableCell>{row.tenantName ?? "—"}</TableCell>
                <TableCell className="text-xs">{row.actorEmail ?? (t.has(`actorType.${row.actorType}` as "actorType.system") ? t(`actorType.${row.actorType}` as "actorType.system") : row.actorType)}</TableCell>
                <TableCell className="max-w-md truncate text-sm">{row.summary ?? "—"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <TablePager page={filters.page} pageCount={pageCount} onPrev={() => push({ page: String(filters.page - 1) })} onNext={() => push({ page: String(filters.page + 1) })} t={t} />
    </div>
  );
}

function TablePager({ page, pageCount, onPrev, onNext, t }: { page: number; pageCount: number; onPrev: () => void; onNext: () => void; t: ReturnType<typeof useTranslations<"admin">> }) {
  return (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="outline" className="min-h-11" disabled={page <= 1} onClick={onPrev}>
        {t("prevPage")}
      </Button>
      <span className="inline-flex min-h-11 items-center tabular-nums">{t("pageOf", { page, total: pageCount })}</span>
      <Button type="button" variant="outline" className="min-h-11" disabled={page >= pageCount} onClick={onNext}>
        {t("nextPage")}
      </Button>
    </div>
  );
}