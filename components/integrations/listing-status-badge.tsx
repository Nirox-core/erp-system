"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import { listingStatusDisplayKey, listingStatusTone } from "@/lib/marketplace/display";
import type { ListingStatus } from "@/lib/marketplace/dto";
import { cn } from "@/lib/utils";

export function ListingStatusBadge({
  status,
  onActionRequired,
  className,
}: {
  status: ListingStatus;
  onActionRequired?: () => void;
  className?: string;
}) {
  const t = useTranslations("integrations");
  const labelKey = listingStatusDisplayKey(status);
  const tone = listingStatusTone(status);
  const needsAction = status === "rejected" || status === "error";

  if (needsAction && onActionRequired) {
    return (
      <button
        type="button"
        onClick={onActionRequired}
        className={cn("cursor-pointer underline-offset-2 hover:underline", className)}
      >
        <StatusBadge tone={tone}>{t(labelKey as "listingStatus.live")}</StatusBadge>
      </button>
    );
  }

  return (
    <StatusBadge tone={tone} className={className}>
      {t(labelKey as "listingStatus.live")}
    </StatusBadge>
  );
}