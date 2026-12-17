"use client";

import { Bell } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useTransition } from "react";

import { markNotificationsReadAction } from "@/app/(dashboard)/actions";
import { Button } from "@/components/ui/button";
import { useActionErrorToast } from "@/components/ui/toaster";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatRelative } from "@/lib/format";
import type { NotificationItem } from "@/lib/tenant/queries";
import { cn } from "@/lib/utils";

/** Notification Center shell: server-fetched, tenant-scoped list. Live push arrives in Phase 7. */
export function NotificationCenter({
  items,
  unreadCount,
  nowMs,
}: {
  items: NotificationItem[];
  unreadCount: number;
  nowMs: number;
}) {
  const t = useTranslations("shell");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const reportError = useActionErrorToast();

  function markAllRead() {
    startTransition(async () => {
      const result = await markNotificationsReadAction();
      if (result.ok) router.refresh();
      else reportError(result);
    });
  }

  return (
    <Popover>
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
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent className="w-96">
        <div className="flex items-center justify-between gap-2 border-b px-4 py-2.5">
          <div>
            <p className="text-sm font-medium">{t("notifications")}</p>
            <p className="text-xs text-muted-foreground tabular-nums">{t("notificationsUnread", { count: unreadCount })}</p>
          </div>
          {unreadCount > 0 ? (
            <Button variant="outline" size="sm" className="min-h-11 cursor-pointer lg:min-h-8" onClick={markAllRead} disabled={pending}>
              {t("markAllRead")}
            </Button>
          ) : null}
        </div>
        {items.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("noNotifications")}</p>
        ) : (
          <ul className="max-h-96 divide-y overflow-y-auto" aria-live="polite">
            {items.map((n) => {
              const body = (
                <>
                  <span className="flex items-start gap-2">
                    <span
                      aria-hidden="true"
                      className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", n.read ? "bg-transparent" : "bg-tenant")}
                    />
                    <span className="min-w-0 flex-1">
                      <span className={cn("block text-sm", !n.read && "font-medium")}>{n.title}</span>
                      {n.body ? <span className="block text-xs text-muted-foreground">{n.body}</span> : null}
                      <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
                        {formatRelative(n.createdAt, nowMs)}
                      </span>
                    </span>
                  </span>
                </>
              );
              return (
                <li key={n.id}>
                  {n.deepLink ? (
                    <Link href={n.deepLink} className="block px-4 py-3 transition-colors hover:bg-accent">
                      {body}
                    </Link>
                  ) : (
                    <div className="px-4 py-3">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
