"use client";

import { Loader2, RefreshCw } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useState, useTransition } from "react";

import { retrySyncJobAction, runSandboxSyncAction } from "@/app/(dashboard)/integrations/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ConnectionDTO, SyncHealthDTO, SyncJobDTO, SyncLogDTO } from "@/lib/marketplace/dto";
import { formatDateTime, formatNumber } from "@/lib/format";

import { ChannelLabel } from "./channel-label";

export function SyncWorkbench({
  jobs,
  logs,
  health,
  connections,
  canManage,
  sandboxWorkspace,
}: {
  jobs: SyncJobDTO[];
  logs: SyncLogDTO[];
  health: SyncHealthDTO;
  connections: ConnectionDTO[];
  canManage: boolean;
  sandboxWorkspace: boolean;
}) {
  const t = useTranslations("integrations");
  const message = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const connectionFilter = searchParams.get("connectionId") ?? "";

  const pushFilter = useCallback(
    (connectionId: string) => {
      const next = new URLSearchParams(searchParams.toString());
      if (connectionId) next.set("connectionId", connectionId);
      else next.delete("connectionId");
      router.push(`/integrations/sync?${next.toString()}`);
    },
    [router, searchParams]
  );

  function connLabel(id: string) {
    const c = connections.find((x) => x.id === id);
    return c ? (
      <ChannelLabel channel={c.channel} region={c.region} connectorId={c.connectorId} />
    ) : (
      <span className="font-mono text-xs tabular-nums">{id.slice(0, 8)}…</span>
    );
  }

  function onRetry(job: SyncJobDTO) {
    if (!canManage || !job.retryable) return;
    setError(null);
    startTransition(async () => {
      const res = await retrySyncJobAction({ jobId: job.id });
      if (!res.ok) setError(message(res));
      else {
        setSuccess(t("jobRetried"));
        router.refresh();
      }
    });
  }

  function onSandboxRun() {
    if (!canManage) return;
    setError(null);
    startTransition(async () => {
      const res = await runSandboxSyncAction();
      if (!res.ok) setError(message(res));
      else {
        setSuccess(t("sandboxSyncDone", { claimed: res.data.claimed, succeeded: res.data.succeeded }));
        router.refresh();
      }
    });
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("syncTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("syncSubtitle")}</p>
        </div>
        {canManage && (sandboxWorkspace || connections.some((c) => c.mode === "sandbox")) ? (
          <Button type="button" className="min-h-11" variant="outline" disabled={pending} onClick={onSandboxRun}>
            {pending ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            {t("runSandboxSync")}
          </Button>
        ) : null}
      </div>

      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {success ? <Alert variant="success">{success}</Alert> : null}

      <dl className="grid grid-cols-2 gap-3 rounded-md border p-4 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">{t("healthQueued")}</dt>
          <dd className="text-lg font-semibold tabular-nums">{health.queued}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("healthRunning")}</dt>
          <dd className="text-lg font-semibold tabular-nums">{health.running}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("healthFailed")}</dt>
          <dd className="text-lg font-semibold tabular-nums">{health.failed}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("healthDead")}</dt>
          <dd className="text-lg font-semibold tabular-nums">{health.dead}</dd>
        </div>
      </dl>

      <div className="space-y-1">
        <Label htmlFor="sync-conn">{t("filterChannel")}</Label>
        <NativeSelect id="sync-conn" className="min-h-11 max-w-xs" value={connectionFilter} onChange={(e) => pushFilter(e.target.value)}>
          <option value="">{t("filterAny")}</option>
          {connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.channel} {c.region}
            </option>
          ))}
        </NativeSelect>
      </div>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">{t("jobsHeading")}</h2>
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("colJobType")}</TableHead>
                <TableHead>{t("colChannel")}</TableHead>
                <TableHead>{t("colStatus")}</TableHead>
                <TableHead className="text-right">{t("colAttempts")}</TableHead>
                <TableHead>{t("colRunAfter")}</TableHead>
                <TableHead>{t("colLastError")}</TableHead>
                {canManage ? <TableHead /> : null}
              </TableRow>
            </TableHeader>
            <TableBody>
              {jobs.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={canManage ? 7 : 6} className="text-center text-muted-foreground">
                    {t("noJobs")}
                  </TableCell>
                </TableRow>
              ) : (
                jobs.map((job) => (
                  <TableRow key={job.id}>
                    <TableCell className="font-mono text-xs">{job.jobType}</TableCell>
                    <TableCell>{connLabel(job.connectionId)}</TableCell>
                    <TableCell>
                      <StatusBadge tone={job.status === "succeeded" ? "success" : job.status === "failed" || job.status === "dead" ? "warning" : "info"}>
                        {t(`jobStatus.${job.status}` as "jobStatus.queued")}
                      </StatusBadge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {job.attempts}/{job.maxAttempts}
                    </TableCell>
                    <TableCell className="tabular-nums text-xs">{formatDateTime(job.runAfter, locale)}</TableCell>
                    <TableCell className="max-w-[12rem] truncate text-xs">{job.lastErrorCode ?? job.lastError ?? "—"}</TableCell>
                    {canManage ? (
                      <TableCell>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          disabled={!job.retryable || pending}
                          onClick={() => onRetry(job)}
                        >
                          {t("retryJob")}
                        </Button>
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </section>

      <section className="space-y-2">
        <h2 className="text-sm font-medium">{t("logsHeading")}</h2>
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("colWhen")}</TableHead>
                <TableHead>{t("colEvent")}</TableHead>
                <TableHead>{t("colLogStatus")}</TableHead>
                <TableHead className="text-right">{t("colAttempt")}</TableHead>
                <TableHead className="text-right">{t("colDuration")}</TableHead>
                <TableHead>{t("colLastError")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {logs.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-muted-foreground">
                    {t("noLogs")}
                  </TableCell>
                </TableRow>
              ) : (
                logs.map((log) => (
                  <TableRow key={log.id}>
                    <TableCell className="tabular-nums text-xs">{formatDateTime(log.createdAt, locale)}</TableCell>
                    <TableCell className="font-mono text-xs">{log.event}</TableCell>
                    <TableCell>
                      <StatusBadge tone={log.status === "success" ? "success" : log.status === "failed" || log.status === "dead" ? "danger" : "neutral"}>
                        {log.status}
                      </StatusBadge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(log.attempt, locale)}</TableCell>
                    <TableCell className="text-right tabular-nums">{log.durationMs ?? "—"}</TableCell>
                    <TableCell className="max-w-[14rem] truncate text-xs">{log.errorCode ?? log.errorMessage ?? "—"}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </section>
    </div>
  );
}