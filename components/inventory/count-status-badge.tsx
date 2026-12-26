"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { StockCountStatus } from "@/lib/inventory/counts";

const TONES = { draft: "neutral", in_progress: "info", pending_approval: "warning", posted: "success", cancelled: "neutral" } as const satisfies Record<StockCountStatus, string>;

export function CountStatusBadge({ status }: { status: StockCountStatus }) {
  const t = useTranslations("stockCounts");
  return <StatusBadge tone={TONES[status]}>{t(`status.${status}`)}</StatusBadge>;
}
