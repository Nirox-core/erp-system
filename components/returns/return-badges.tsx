"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { ClaimStatus, ReturnStatus } from "@/lib/returns/schemas";

const RETURN_TONE = { requested: "warning", received: "info", inspected: "info", approved: "info", resolved: "success", rejected: "danger", cancelled: "neutral" } as const;
const CLAIM_TONE = { draft: "neutral", submitted: "info", under_review: "info", approved: "warning", rejected: "danger", reimbursed: "success" } as const;

export function ReturnStatusBadge({ status }: { status: ReturnStatus }) {
  const t = useTranslations("returns.status");
  return <StatusBadge tone={RETURN_TONE[status]}>{t(status)}</StatusBadge>;
}

export function ClaimStatusBadge({ status }: { status: ClaimStatus }) {
  const t = useTranslations("returns.claim.status");
  return <StatusBadge tone={CLAIM_TONE[status]}>{t(status)}</StatusBadge>;
}
