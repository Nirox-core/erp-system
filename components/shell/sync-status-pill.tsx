"use client";

import { AlertTriangle, CheckCircle2, CircleDashed, FlaskConical, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { channelLabelKey } from "@/lib/marketplace/display";
import type { SyncHealthDTO } from "@/lib/marketplace/dto";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatRelative } from "@/lib/format";
import { REFRESH_EVENT } from "@/lib/session/refresh-event";
import type { ChannelStatus } from "@/lib/tenant/queries";
import { cn } from "@/lib/utils";

import { leaveForSignIn } from "./idle-sign-out";

const POLL_MS = 60_000;
const HEALTHY = new Set(["connected", "sandbox"]);
const KNOWN_STATUS = new Set(["connected", "sandbox", "error", "syncing", "disconnected", "pending"]);

type PollBody = { channels: ChannelStatus[]; syncHealth: SyncHealthDTO | null; now: number };

/**
 * Live Channel Sync Status: server-rendered first, then polled from a tenant-scoped route
 * (RLS on the server; no browser connection to the database or Realtime in Phase 2).
 */
export function SyncStatusPill({
  initial,
  initialHealth,
  nowMs,
}: {
  initial: ChannelStatus[];
  initialHealth: SyncHealthDTO | null;
  nowMs: number;
}) {
  const t = useTranslations("shell");
  const tc = useTranslations("channels");
  const [channels, setChannels] = useState(initial);
  const [syncHealth, setSyncHealth] = useState(initialHealth);
  const [now, setNow] = useState(nowMs);

  useEffect(() => {
    let cancelled = false;
    let loading = false;
    let stopped = false;
    const load = async () => {
      if (loading || stopped || document.visibilityState !== "visible") return;
      loading = true;
      try {
        const res = await fetch("/api/channel-status", { cache: "no-store", signal: AbortSignal.timeout(30_000) });
        if (res.status === 401 || res.status === 403) {
          stopped = true;
          window.clearInterval(timer);
          if (res.status === 401) leaveForSignIn();
          return;
        }
        if (!res.ok) {
          console.warn("[sync-pill] status refresh failed", res.status);
          return;
        }
        const body = (await res.json()) as PollBody;
        if (!cancelled) {
          setChannels(body.channels);
          setSyncHealth(body.syncHealth);
          setNow(body.now);
        }
      } catch (err) {
        console.warn("[sync-pill] status refresh error", err);
      } finally {
        loading = false;
      }
    };
    const timer = window.setInterval(() => void load(), POLL_MS);
    const onRefresh = () => void load();
    window.addEventListener(REFRESH_EVENT, onRefresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener(REFRESH_EVENT, onRefresh);
    };
  }, []);

  const queueProblems =
    syncHealth !== null && (syncHealth.failed > 0 || syncHealth.dead > 0 || syncHealth.queued + syncHealth.running > 0);
  const unhealthy = channels.filter((c) => !HEALTHY.has(c.status));
  const allSandbox = channels.length > 0 && channels.every((c) => c.sandbox);
  const tone =
    channels.length === 0
      ? "idle"
      : unhealthy.length > 0 || (queueProblems && syncHealth && (syncHealth.failed > 0 || syncHealth.dead > 0))
        ? "warn"
        : allSandbox
          ? "sandbox"
          : "ok";
  const label =
    tone === "idle"
      ? t("syncNone")
      : tone === "warn"
        ? t("syncAttention", { count: Math.max(unhealthy.length, syncHealth?.failed ?? 0, 1) })
        : tone === "sandbox"
          ? t("syncSandbox")
          : t("syncAllHealthy");

  const ToneIcon =
    tone === "ok" ? CheckCircle2 : tone === "warn" ? AlertTriangle : tone === "sandbox" ? FlaskConical : CircleDashed;

  return (
    <Popover>
      <PopoverTrigger
        className="inline-flex min-h-11 lg:min-h-9 cursor-pointer items-center gap-2 rounded-full border px-3 text-xs font-medium transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        aria-label={`${t("syncTitle")}: ${label}`}
      >
        <ToneIcon
          aria-hidden="true"
          className={cn(
            "size-3.5",
            tone === "ok" && "text-emerald-600 dark:text-emerald-400",
            tone === "warn" && "text-amber-600 dark:text-amber-400",
            tone === "sandbox" && "text-sky-600 dark:text-sky-400",
            tone === "idle" && "text-muted-foreground"
          )}
        />
        <span className="hidden whitespace-nowrap tabular-nums sm:inline">{label}</span>
      </PopoverTrigger>
      <PopoverContent className="w-80">
        <div className="flex items-center gap-2 border-b px-4 py-3 text-sm font-medium">
          <RefreshCw className="size-4 text-muted-foreground" aria-hidden="true" />
          {t("syncTitle")}
        </div>
        {syncHealth ? (
          <div className="border-b px-4 py-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">{t("syncQueueTitle")}</p>
            <dl className="mt-2 grid grid-cols-2 gap-2 tabular-nums">
              <div>
                <dt>{t("syncQueued")}</dt>
                <dd className="font-medium text-foreground">{syncHealth.queued}</dd>
              </div>
              <div>
                <dt>{t("syncRunning")}</dt>
                <dd className="font-medium text-foreground">{syncHealth.running}</dd>
              </div>
              <div>
                <dt>{t("syncFailed")}</dt>
                <dd className="font-medium text-foreground">{syncHealth.failed}</dd>
              </div>
              <div>
                <dt>{t("syncDead")}</dt>
                <dd className="font-medium text-foreground">{syncHealth.dead}</dd>
              </div>
            </dl>
            <Link href="/integrations/sync" className="mt-2 inline-block text-xs font-medium text-primary underline-offset-2 hover:underline">
              {t("syncViewJobs")}
            </Link>
          </div>
        ) : null}
        {channels.length === 0 ? (
          <p className="px-4 py-4 text-sm text-muted-foreground">{t("syncConnectLater")}</p>
        ) : (
          <ul className="divide-y">
            {channels.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="block truncate font-medium">
                    {tc(channelLabelKey(c.channel, c.region) as "amazon")}
                    <span className="ml-1 text-xs text-muted-foreground tabular-nums">{c.region}</span>
                  </span>
                  <span className="block text-xs text-muted-foreground tabular-nums">
                    {c.lastSyncAt ? t("syncLastSync", { when: formatRelative(c.lastSyncAt, now) }) : t("syncNever")}
                  </span>
                </span>
                <span
                  className={cn(
                    "shrink-0 rounded-md border px-2 py-0.5 text-xs",
                    HEALTHY.has(c.status) ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"
                  )}
                >
                  {t(KNOWN_STATUS.has(c.status) ? (`status_${c.status}` as "status_error") : "status_disconnected")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}