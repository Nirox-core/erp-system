"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { SeverityBadge, BatchBadge } from "@/components/notifications/notification-badges";
import type { NotificationDTO } from "@/lib/notifications/dto";
import { payloadSummary, safeNotificationLink } from "@/lib/notifications/client-display";
import { formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";

export function NotificationListItem({
  item,
  nowMs,
  compact,
  onMarkRead,
  markReadPending,
  onNavigate,
}: {
  item: NotificationDTO;
  nowMs: number;
  compact?: boolean;
  onMarkRead?: (id: string) => void;
  markReadPending?: boolean;
  onNavigate?: () => void;
}) {
  const t = useTranslations("alerts");
  const locale = useLocale();
  const href = safeNotificationLink(item);
  const meta = payloadSummary(item.payload, locale, nowMs);

  const body = (
    <span className="flex items-start gap-2">
      <span
        aria-hidden="true"
        className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", item.read ? "bg-transparent" : "bg-tenant")}
      />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <SeverityBadge severity={item.severity} />
          {item.isBatch && item.batchCount ? <BatchBadge count={item.batchCount} /> : null}
        </span>
        <span className={cn("mt-0.5 block text-sm tabular-nums", !item.read && "font-medium")}>{item.title}</span>
        {item.body ? <span className="block text-xs text-muted-foreground">{item.body}</span> : null}
        {meta ? <span className="block text-xs tabular-nums text-muted-foreground">{meta}</span> : null}
        <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
          {formatRelative(item.createdAt, Math.max(nowMs, Date.parse(item.createdAt)), locale)}
        </span>
      </span>
    </span>
  );

  const className = cn("block px-4 transition-colors hover:bg-accent", compact ? "py-2.5" : "py-3");

  // The button is a sibling of the link, never nested inside it.
  return (
    <div>
      {href ? (
        <Link href={href} className={className} onClick={onNavigate}>
          {body}
        </Link>
      ) : (
        <div className={className}>{body}</div>
      )}
      {!item.read && onMarkRead ? (
        <div className="px-4 pb-2 pl-[30px]">
          <button
            type="button"
            className="min-h-11 cursor-pointer rounded-md border px-3 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
            disabled={markReadPending}
            onClick={() => onMarkRead(item.id)}
          >
            {t("markRead")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
