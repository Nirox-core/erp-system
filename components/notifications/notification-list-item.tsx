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
}: {
  item: NotificationDTO;
  nowMs: number;
  compact?: boolean;
  onMarkRead?: (id: string) => void;
  markReadPending?: boolean;
}) {
  const t = useTranslations("alerts");
  const locale = useLocale();
  const href = safeNotificationLink(item);
  const meta = payloadSummary(item.payload, locale);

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
        <span className={cn("mt-0.5 block text-sm", !item.read && "font-medium")}>{item.title}</span>
        {item.body ? <span className="block text-xs text-muted-foreground">{item.body}</span> : null}
        {meta ? <span className="block text-xs tabular-nums text-muted-foreground">{meta}</span> : null}
        <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
          {formatRelative(item.createdAt, nowMs)}
        </span>
        {!item.read && onMarkRead ? (
          <button
            type="button"
            className="mt-2 min-h-9 cursor-pointer rounded-md border px-2 text-xs font-medium hover:bg-accent disabled:opacity-50"
            disabled={markReadPending}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              onMarkRead(item.id);
            }}
          >
            {t("markRead")}
          </button>
        ) : null}
      </span>
    </span>
  );

  const className = cn("block px-4 transition-colors hover:bg-accent", compact ? "py-2.5" : "py-3");

  if (href) {
    return (
      <Link href={href} className={className}>
        {body}
      </Link>
    );
  }
  return <div className={className}>{body}</div>;
}