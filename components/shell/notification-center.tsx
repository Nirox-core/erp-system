"use client";

import { Bell, RefreshCw, Volume2, VolumeX, WifiOff } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import { markNotificationsReadAction } from "@/app/(dashboard)/actions";
import { useNotificationStream } from "@/components/notifications/notification-stream-provider";
import { NotificationListItem } from "@/components/notifications/notification-list-item";
import { useNow } from "@/components/notifications/use-now";
import { Button } from "@/components/ui/button";
import { useActionErrorToast } from "@/components/ui/toaster";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { isTabChimeMuted, setTabChimeMuted } from "@/lib/notifications/chime";
import { requestRefresh } from "@/lib/session/refresh-event";
import { cn } from "@/lib/utils";

export function NotificationCenter({ nowMs: serverNowMs }: { nowMs: number }) {
  const t = useTranslations("shell");
  const tAlerts = useTranslations("alerts");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [markOnePending, startMarkOne] = useTransition();
  const reportError = useActionErrorToast();
  const { items, unreadCount, latestSeq, streamState, checking, markItemReadLocal } = useNotificationStream();
  const [chimeMuted, setChimeMuted] = useState(false);
  const [open, setOpen] = useState(false);
  const nowMs = useNow(serverNowMs);
  const pathname = usePathname();

  // The shell persists across navigation, so close the popover when the route changes.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    setChimeMuted(isTabChimeMuted());
  }, []);

  function toggleChime() {
    const next = !chimeMuted;
    setTabChimeMuted(next);
    setChimeMuted(next);
  }

  function markAllRead() {
    startTransition(async () => {
      const result = await markNotificationsReadAction({ upToSeq: latestSeq });
      if (result.ok) router.refresh();
      else reportError(result);
    });
  }

  function markOne(id: string) {
    startMarkOne(async () => {
      const result = await markNotificationsReadAction({ ids: [id] });
      if (result.ok) {
        markItemReadLocal(id);
        router.refresh();
      } else reportError(result);
    });
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className="relative inline-flex size-11 lg:size-9 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        aria-label={`${t("notifications")} — ${t("notificationsUnread", { count: unreadCount })}`}
      >
        <Bell className="size-4" aria-hidden="true" />
        {unreadCount > 0 ? (
          <span
            aria-hidden="true"
            className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-4 text-destructive-foreground tabular-nums"
          >
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        ) : null}
        {streamState === "paused" ? (
          <span className="absolute bottom-0.5 right-0.5 size-1.5 rounded-full bg-amber-500" aria-hidden="true" />
        ) : null}
      </PopoverTrigger>
      <PopoverContent className="w-96 p-0">
        <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
          <div>
            <p className="text-sm font-medium">{t("notifications")}</p>
            <p className="text-xs text-muted-foreground tabular-nums">{t("notificationsUnread", { count: unreadCount })}</p>
          </div>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-11 shrink-0 cursor-pointer"
              aria-label={chimeMuted ? tAlerts("unmuteChime") : tAlerts("muteChime")}
              onClick={toggleChime}
            >
              {chimeMuted ? <VolumeX className="size-4" /> : <Volume2 className="size-4" />}
            </Button>
            {unreadCount > 0 ? (
              <Button variant="outline" size="sm" className="min-h-11 cursor-pointer" onClick={markAllRead} disabled={pending}>
                {t("markAllRead")}
              </Button>
            ) : null}
          </div>
        </div>
        {streamState === "paused" ? (
          <div className="flex items-center gap-2 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground" role="status">
            <WifiOff className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="flex-1">{tAlerts("liveDisconnected")}</span>
            <Button type="button" variant="outline" size="sm" className="h-11 cursor-pointer" aria-disabled={checking} onClick={() => (checking ? undefined : requestRefresh())}>
              <RefreshCw className={cn("size-3.5", checking && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
              {checking ? tAlerts("checking") : tAlerts("checkNow")}
            </Button>
          </div>
        ) : null}
        {streamState === "stopped" ? (
          <p className="border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground" role="status">
            {tAlerts("liveSignedOut")}
          </p>
        ) : null}
        {items.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("noNotifications")}</p>
        ) : (
          <ul className="max-h-96 divide-y overflow-y-auto" aria-live="polite">
            {items.map((n) => (
              <li key={n.id}>
                <NotificationListItem
                  item={n}
                  nowMs={nowMs}
                  compact
                  onMarkRead={markOne}
                  markReadPending={markOnePending}
                  onNavigate={() => setOpen(false)}
                />
              </li>
            ))}
          </ul>
        )}
        <div className="border-t px-4 py-2.5">
          <Link href="/settings/notifications" onClick={() => setOpen(false)} className={cn("flex min-h-11 items-center text-xs font-medium text-muted-foreground hover:text-foreground")}>
            {tAlerts("openFeed")}
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}