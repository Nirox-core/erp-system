"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { markNotificationsReadAction } from "@/app/(dashboard)/actions";
import { NotificationListItem } from "@/components/notifications/notification-list-item";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { NotificationDTO } from "@/lib/notifications/dto";
import { NOTIFICATION_EVENT_TYPES, NOTIFICATION_SEVERITIES, type NotificationEventType } from "@/lib/notifications/events";

export function NotificationFeedPanel({
  initialItems,
  initialUnread,
  latestSeq,
  nowMs,
}: {
  initialItems: NotificationDTO[];
  initialUnread: number;
  latestSeq: number;
  nowMs: number;
}) {
  const t = useTranslations("alerts");
  const locale = useLocale();
  const router = useRouter();
  const reportError = useActionErrorToast();
  const [items, setItems] = useState(initialItems);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [eventFilter, setEventFilter] = useState<"all" | NotificationEventType>("all");
  const [severityFilter, setSeverityFilter] = useState<"all" | (typeof NOTIFICATION_SEVERITIES)[number]>("all");
  const [pending, startTransition] = useTransition();

  const filtered = useMemo(() => {
    return items.filter((n) => {
      if (unreadOnly && n.read) return false;
      if (eventFilter !== "all" && n.eventType !== eventFilter) return false;
      if (severityFilter !== "all" && n.severity !== severityFilter) return false;
      return true;
    });
  }, [items, unreadOnly, eventFilter, severityFilter]);

  function markAll() {
    startTransition(async () => {
      const result = await markNotificationsReadAction({ upToSeq: latestSeq });
      if (result.ok) {
        setItems((list) => list.map((n) => ({ ...n, read: true })));
        router.refresh();
      } else reportError(result);
    });
  }

  function markOne(id: string) {
    startTransition(async () => {
      const result = await markNotificationsReadAction({ ids: [id] });
      if (result.ok) {
        setItems((list) => list.map((n) => (n.id === id ? { ...n, read: true } : n)));
        router.refresh();
      } else reportError(result);
    });
  }

  return (
    <section className="space-y-4" aria-labelledby="alerts-feed-title">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="space-y-1">
          <h1 id="alerts-feed-title" className="text-base font-semibold">
            {t("feedTitle")}
          </h1>
          <p className="text-sm text-muted-foreground">{t("feedSubtitle")}</p>
          <p className="text-xs tabular-nums text-muted-foreground">
            {t("unreadCount", { count: initialUnread })}
          </p>
        </div>
        {initialUnread > 0 ? (
          <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={markAll}>
            {t("markAllRead")}
          </Button>
        ) : null}
      </header>

      <div className="grid gap-3 rounded-lg border p-4 sm:grid-cols-3">
        <div className="space-y-1.5">
          <Label>{t("filterRead")}</Label>
          <Select value={unreadOnly ? "unread" : "all"} onValueChange={(v) => setUnreadOnly(v === "unread")}>
            <SelectTrigger className="min-h-11 cursor-pointer">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filterAll")}</SelectItem>
              <SelectItem value="unread">{t("filterUnread")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label>{t("filterEvent")}</Label>
          <Select value={eventFilter} onValueChange={(v) => setEventFilter(v as typeof eventFilter)}>
            <SelectTrigger className="min-h-11 cursor-pointer">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filterAll")}</SelectItem>
              {NOTIFICATION_EVENT_TYPES.map((ev) => (
                <SelectItem key={ev} value={ev}>
                  {t(`eventTypes.${ev}` as "eventTypes.order.created")}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label>{t("filterSeverity")}</Label>
          <Select value={severityFilter} onValueChange={(v) => setSeverityFilter(v as typeof severityFilter)}>
            <SelectTrigger className="min-h-11 cursor-pointer">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filterAll")}</SelectItem>
              {NOTIFICATION_SEVERITIES.map((s) => (
                <SelectItem key={s} value={s}>
                  {t(`severity.${s}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {filtered.length === 0 ? (
        <p className="rounded-lg border px-4 py-8 text-center text-sm text-muted-foreground">{t("feedEmpty")}</p>
      ) : (
        <ul className="divide-y rounded-lg border" aria-live="polite">
          {filtered.map((n) => (
            <li key={n.id}>
              <NotificationListItem item={n} nowMs={nowMs} onMarkRead={markOne} markReadPending={pending} />
            </li>
          ))}
        </ul>
      )}
      <p className="sr-only" lang={locale}>
        {filtered.length}
      </p>
    </section>
  );
}