"use client";

import { AlertTriangle, CheckCircle2, CircleDashed, FlaskConical, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatRelative } from "@/lib/format";
import type { ChannelStatus } from "@/lib/tenant/queries";
import { cn } from "@/lib/utils";

const POLL_MS = 60_000;
const HEALTHY = new Set(["connected", "sandbox"]);
const KNOWN_CHANNELS = new Set(["amazon", "flipkart", "shopify", "woocommerce", "pos", "b2b", "sandbox_simulator"]);
const KNOWN_STATUS = new Set(["connected", "sandbox", "error", "syncing", "disconnected"]);

/**
 * Live Channel Sync Status: server-rendered first, then polled from a tenant-scoped route
 * (RLS on the server; no browser connection to the database or Realtime in Phase 2).
 */
export function SyncStatusPill({ initial, nowMs }: { initial: ChannelStatus[]; nowMs: number }) {
  const t = useTranslations("shell");
  const tc = useTranslations("channels");
  const [channels, setChannels] = useState(initial);
  const [now, setNow] = useState(nowMs);

  useEffect(() => {
    let cancelled = false;
    const timer = window.setInterval(async () => {
      // Hidden tabs don't poll; signed-out / removed sessions stop polling for good (a stale
      // tab must not keep generating access-denied audit rows).
      if (document.visibilityState !== "visible") return;
      try {
        const res = await fetch("/api/channel-status", { cache: "no-store" });
        if (res.status === 401 || res.status === 403) {
          window.clearInterval(timer);
          if (res.status === 401) window.location.assign("/sign-in");
          return;
        }
        if (!res.ok) {
          console.warn("[sync-pill] status refresh failed", res.status);
          return;
        }
        const body = (await res.json()) as { channels: ChannelStatus[]; now: number };
        if (!cancelled) {
          setChannels(body.channels);
          setNow(body.now);
        }
      } catch (err) {
        console.warn("[sync-pill] status refresh error", err);
      }
    }, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const unhealthy = channels.filter((c) => !HEALTHY.has(c.status));
  const allSandbox = channels.length > 0 && channels.every((c) => c.sandbox);
  const tone =
    channels.length === 0 ? "idle" : unhealthy.length > 0 ? "warn" : allSandbox ? "sandbox" : "ok";
  const label =
    tone === "idle"
      ? t("syncNone")
      : tone === "warn"
        ? t("syncAttention", { count: unhealthy.length })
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
        {/* Distinct icon shapes per state, so status never relies on color alone. */}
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
        {channels.length === 0 ? (
          <p className="px-4 py-4 text-sm text-muted-foreground">{t("syncConnectLater")}</p>
        ) : (
          <ul className="divide-y">
            {channels.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="block truncate font-medium">
                    {tc(KNOWN_CHANNELS.has(c.channel) ? (c.channel as "amazon") : "other")}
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
