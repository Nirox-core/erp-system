"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useState, useTransition } from "react";

import { adminRequeueJobAction } from "@/app/admin/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useActionErrorToast } from "@/components/ui/toaster";
import { formatDateTime } from "@/lib/format";
import type { PlatformFailure } from "@/lib/platform/dto";
import { FAILURE_KINDS } from "@/lib/platform/schemas";

export function JobsWorkbench({
  rows,
  totalRows,
  filters,
}: {
  rows: PlatformFailure[];
  totalRows: number;
  filters: { kind: string; page: number; pageSize: number };
}) {
  const t = useTranslations("admin");
  const tAlerts = useTranslations("alerts");
  /** Job types and alert event types get words; anything unknown (webhook event names) stays as the identifier. */
  function labelOf(label: string): string {
    if (filters.kind === "notification") {
      const key = `eventTypes.${label}` as "eventTypes.order.created";
      return tAlerts.has(key) ? tAlerts(key) : label;
    }
    const key = `jobLabel.${label.replace(/\./g, "_")}` as "jobLabel.connection_test";
    return t.has(key) ? t(key) : label;
  }
  const locale = useLocale();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const push = useCallback(
    (patch: Record<string, string | undefined>) => {
      const next = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      router.push(`/admin/jobs?${next.toString()}`, { scroll: false });
    },
    [router, searchParams]
  );

  function requeue(row: PlatformFailure) {
    const reason = window.prompt(t("reasonRequired"));
    if (!reason) return;
    setError(null);
    startTransition(async () => {
      const kind = filters.kind === "notification" ? "notification" : "sync_job";
      const result = await adminRequeueJobAction({ kind, id: row.id, reason });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
      } else router.refresh();
    });
  }

  const pageCount = Math.max(1, Math.ceil(totalRows / filters.pageSize));

  return (
    <div className="space-y-4">
      <SectionHead title={t("jobsTitle")} subtitle={t("jobsSubtitle")} />
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          push({ kind: String(fd.get("kind") ?? "sync_job"), page: "1" });
        }}
      >
        <div className="space-y-1">
          <Label htmlFor="job-kind">{t("failureKindLabel")}</Label>
          <NativeSelect id="job-kind" name="kind" defaultValue={filters.kind} className="min-h-11">
            {FAILURE_KINDS.map((k) => (
              <option key={k} value={k}>
                {t(`failureKind.${k}` as "failureKind.sync_job")}
              </option>
            ))}
          </NativeSelect>
        </div>
        <Button type="submit" variant="outline" className="min-h-11">
          {t("applyFilters")}
        </Button>
      </form>
      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("tenant")}</TableHead>
              <TableHead>{t("label")}</TableHead>
              <TableHead>{t("status")}</TableHead>
              <TableHead>{t("failedAt")}</TableHead>
              <TableHead />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell>{row.tenantName}</TableCell>
                <TableCell className="max-w-xs truncate">{labelOf(row.label)}</TableCell>
                <TableCell>
                  <StatusBadge tone={row.retryable ? "warning" : "neutral"}>{t.has(`jobStatus.${row.status}` as "jobStatus.dead") ? t(`jobStatus.${row.status}` as "jobStatus.dead") : row.status}</StatusBadge>
                </TableCell>
                <TableCell className="tabular-nums text-muted-foreground">{formatDateTime(row.failedAt, locale)}</TableCell>
                <TableCell>
                  {row.retryable && filters.kind !== "webhook" ? (
                    <Button type="button" size="sm" variant="outline" className="min-h-11" disabled={pending} onClick={() => requeue(row)}>
                      {t("requeue")}
                    </Button>
                  ) : null}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <TablePager page={filters.page} pageCount={pageCount} onPrev={() => push({ page: String(filters.page - 1) })} onNext={() => push({ page: String(filters.page + 1) })} t={t} />
    </div>
  );
}

function SectionHead({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div>
      <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
      <p className="text-sm text-muted-foreground">{subtitle}</p>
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