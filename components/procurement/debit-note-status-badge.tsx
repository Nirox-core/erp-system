"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { SupplierReturnStatus } from "@/lib/procurement/schemas";

const TONE = { draft: "warning", issued: "success", cancelled: "neutral" } as const;

export function DebitNoteStatusBadge({ status }: { status: SupplierReturnStatus }) {
  const t = useTranslations("debitNotes.status");
  return <StatusBadge tone={TONE[status]}>{t(status)}</StatusBadge>;
}
