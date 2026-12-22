"use client";

import { useTranslations } from "next-intl";

import type { NotificationSeverity } from "@/lib/notifications/events";
import { cn } from "@/lib/utils";

export function SeverityBadge({ severity }: { severity: NotificationSeverity }) {
  const t = useTranslations("alerts");
  return (
    <span
      className={cn(
        "inline-flex rounded border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide tabular-nums",
        severity === "critical" && "border-destructive/50 text-destructive",
        severity === "warning" && "border-amber-500/50 text-amber-700 dark:text-amber-300",
        severity === "info" && "border-border text-muted-foreground"
      )}
    >
      {t(`severity.${severity}`)}
    </span>
  );
}

export function BatchBadge({ count }: { count: number }) {
  const t = useTranslations("alerts");
  return (
    <span className="inline-flex rounded border border-sky-500/40 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-800 dark:text-sky-200 tabular-nums">
      {t("batchPill", { count })}
    </span>
  );
}