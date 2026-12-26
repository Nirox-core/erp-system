"use client";

import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";

import { StatusBadge } from "@/components/status-badge";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatNumber } from "@/lib/format";
import type { PlatformSecurityEvent, SecurityEvent } from "@/lib/security/event-types";

import { useSecurityEventLabels } from "./use-security-event-labels";

/** One event. Shows only the fields the database releases for this list (app.security_event_details), never the raw row. */
export function SecurityEventDrawer({
  event,
  opener,
  statusTone,
  onClose,
}: {
  event: SecurityEvent & Partial<Pick<PlatformSecurityEvent, "tenantId" | "tenantName">>;
  /** The row's button: the keyboard position goes back there. Radix does that only for its own SheetTrigger. */
  opener: HTMLElement;
  statusTone: "success" | "warning" | "danger";
  onClose: () => void;
}) {
  const t = useTranslations("securityEvents");
  const locale = useLocale();
  const labels = useSecurityEventLabels();
  const d = event.details;
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" }).format(new Date(event.createdAt));

  const general: [string, ReactNode][] = [
    [t("detail.when"), <time key="when" dateTime={event.createdAt}>{t("utc", { when })}</time>],
    [t("detail.actor"), event.actorEmail ?? (event.accountEmail ? null : labels.person(event))],
    [t("detail.account"), event.accountEmail],
    ...(event.tenantId === undefined ? [] : ([[t("detail.workspace"), event.tenantId ? (event.tenantName ?? event.tenantId) : t("noWorkspace")]] as [string, ReactNode][])),
    [t("detail.workspaceId"), event.tenantId ? <Code key="workspace">{event.tenantId}</Code> : null],
    [t("detail.ip"), event.ip ? <Code key="ip">{event.ip}</Code> : null],
    [t("detail.device"), event.userAgent],
  ];
  const specific: [string, ReactNode][] = [
    [t("detail.documentType"), d.documentType && labels.word("documentType", d.documentType)],
    [t("detail.reference"), d.reference],
    [t("detail.oldRole"), d.oldRole && labels.role(d.oldRole)],
    [t("detail.newRole"), d.newRole && labels.role(d.newRole)],
    [t("detail.channel"), d.channel],
    [t("detail.step"), d.step && labels.word("step", d.step)],
    [t("detail.reason"), d.reason && labels.word("reason", d.reason)],
    [t("detail.limitedBy"), d.limitedBy && labels.word("limitedBy", d.limitedBy)],
    [t("detail.suppressedRepeats"), d.suppressedRepeats ? formatNumber(d.suppressedRepeats, locale) : null],
  ];
  const record: [string, ReactNode][] = [
    [t("detail.record"), labels.word("record", event.entityType)],
    [t("detail.recordId"), event.entityId ? <Code key="record">{event.entityId}</Code> : null],
    [t("detail.action"), <Code key="action">{event.action}</Code>],
    [t("detail.eventId"), <Code key="id">{event.id}</Code>],
  ];

  return (
    <Sheet open onOpenChange={(next) => (next ? undefined : onClose())}>
      <SheetContent className="flex w-full flex-col gap-6 overflow-y-auto sm:max-w-lg" onCloseAutoFocus={() => opener.focus()}>
        <SheetHeader className="space-y-2 pr-14 text-left">
          <SheetTitle>{labels.action(event.action)}</SheetTitle>
          <SheetDescription>{labels.category(event.category)}</SheetDescription>
          <div>
            <StatusBadge tone={statusTone}>{t(`status.${event.status}`)}</StatusBadge>
          </div>
        </SheetHeader>
        <Facts title={t("detail.general")} facts={general} />
        <Facts title={t("detail.specific")} facts={specific} />
        <Facts title={t("detail.technical")} facts={record} />
      </SheetContent>
    </Sheet>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <span className="break-all font-mono text-xs tabular-nums">{children}</span>;
}

function Facts({ title, facts }: { title: string; facts: [string, ReactNode][] }) {
  const shown = facts.filter(([, value]) => value !== null && value !== undefined && value !== "");
  if (shown.length === 0) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">{title}</h3>
      <dl className="divide-y rounded-md border text-sm">
        {shown.map(([label, value]) => (
          <div key={label} className="grid grid-cols-[8rem_minmax(0,1fr)] gap-3 px-3 py-2">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-words tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
