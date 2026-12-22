"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import { cn } from "@/lib/utils";

/** Subtle badge for virtual combo / bundle SKUs (selling & catalog surfaces). */
export function ComboBadge({ className }: { className?: string }) {
  const t = useTranslations("catalog");
  return (
    <StatusBadge tone="info" className={cn("font-normal", className)}>
      {t("comboBadge")}
    </StatusBadge>
  );
}