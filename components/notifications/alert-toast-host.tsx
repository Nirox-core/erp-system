"use client";

import { X } from "lucide-react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { createToastTimer } from "@/lib/forms/toast-queue";
import { useNow } from "@/components/notifications/use-now";
import { SeverityBadge, BatchBadge } from "@/components/notifications/notification-badges";
import { useNotificationStream } from "@/components/notifications/notification-stream-provider";
import type { NotificationDTO } from "@/lib/notifications/dto";
import { payloadSummary, safeNotificationLink } from "@/lib/notifications/client-display";
import { formatRelative } from "@/lib/format";

const MAX = 3;
const TTL_MS = 8000;

export function AlertToastHost({ nowMs: serverNowMs, toastEnabled }: { nowMs: number; toastEnabled: boolean }) {
  const t = useTranslations("alerts");
  const nowMs = useNow(serverNowMs, 5_000);
  const locale = useLocale();
  const { onLiveNotification } = useNotificationStream();
  const [toasts, setToasts] = useState<NotificationDTO[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof createToastTimer>>());

  useEffect(() => {
    if (!toastEnabled) return;
    return onLiveNotification((n) => {
      setToasts((list) => [n, ...list.filter((x) => x.id !== n.id)].slice(0, MAX));
      timers.current.get(n.id)?.cancel();
      const timer = createToastTimer(TTL_MS, () => {
        setToasts((list) => list.filter((x) => x.id !== n.id));
        timers.current.delete(n.id);
      });
      timers.current.set(n.id, timer);
    });
  }, [onLiveNotification, toastEnabled]);

  useEffect(
    () => () => {
      timers.current.forEach((timer) => timer.cancel());
      timers.current.clear();
    },
    []
  );

  if (!toastEnabled || toasts.length === 0) return null;

  return (
    <div data-toast aria-live="off" className="pointer-events-none fixed inset-x-3 top-16 z-[55] flex flex-col gap-2 sm:inset-x-auto sm:right-4 sm:top-16 sm:max-w-sm">
      {toasts.map((n) => {
        const href = safeNotificationLink(n);
        const meta = payloadSummary(n.payload, locale, nowMs);
        const inner = (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              <SeverityBadge severity={n.severity} />
              {n.isBatch && n.batchCount ? <BatchBadge count={n.batchCount} /> : null}
              {n.sourceChannel ? (
                <span className="text-[10px] uppercase text-muted-foreground">{n.sourceChannel.replace(/_/g, " ")}</span>
              ) : null}
            </div>
            <p className="mt-1 text-sm font-medium leading-snug">{n.title}</p>
            {n.body ? <p className="text-xs text-muted-foreground">{n.body}</p> : null}
            {meta ? <p className="text-xs tabular-nums text-muted-foreground">{meta}</p> : null}
            <p className="text-[10px] tabular-nums text-muted-foreground">{formatRelative(n.createdAt, Math.max(nowMs, Date.parse(n.createdAt)), locale)}</p>
          </>
        );
        return (
          <div
            key={n.id}
            role="status"
            // Being read or operated: the time stops.
            onMouseEnter={() => timers.current.get(n.id)?.pause()}
            onMouseLeave={(e) => {
              if (!e.currentTarget.contains(document.activeElement)) timers.current.get(n.id)?.resume();
            }}
            onFocus={() => timers.current.get(n.id)?.pause()}
            onBlur={(e) => {
              if (!e.currentTarget.matches(":hover")) timers.current.get(n.id)?.resume();
            }}
            className="pointer-events-auto rounded-md border bg-background px-3 py-2.5 text-sm shadow-md"
          >
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                {href ? (
                  <Link
                    href={href}
                    className="block transition-colors hover:text-foreground"
                    onClick={() => setToasts((l) => l.filter((x) => x.id !== n.id))}
                  >
                    {inner}
                  </Link>
                ) : (
                  inner
                )}
              </div>
              <button
                type="button"
                className="-m-1 inline-flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
                aria-label={t("dismissToast")}
                onClick={() => setToasts((l) => l.filter((x) => x.id !== n.id))}
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}