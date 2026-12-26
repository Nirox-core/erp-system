"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { PickListStatus } from "@/lib/logistics/pick-list-core";

const TONES = { open: "info", completed: "success", cancelled: "neutral" } as const satisfies Record<PickListStatus, string>;

export function PickListStatusBadge({ status }: { status: PickListStatus }) {
  const t = useTranslations("pickLists");
  return <StatusBadge tone={TONES[status]}>{t(`status.${status}`)}</StatusBadge>;
}
