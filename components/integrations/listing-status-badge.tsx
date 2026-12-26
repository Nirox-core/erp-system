"use client";

import { ChevronRight } from "lucide-react";
import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import { listingNeedsAction, listingStatusDisplayKey, listingStatusTone } from "@/lib/marketplace/display";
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

  if (listingNeedsAction(status) && onActionRequired) {
    return (
      <button
        type="button"
        onClick={onActionRequired}
        title={t("showListingError")}
        className={cn("inline-flex min-h-11 cursor-pointer items-center underline-offset-2 hover:underline", className)}
      >
        <StatusBadge tone={tone}>
          {t(labelKey as "listingStatus.live")}
          <ChevronRight className="size-3" aria-hidden="true" />
        </StatusBadge>
      </button>
    );
  }

  return (
    <StatusBadge tone={tone} className={className}>
      {t(labelKey as "listingStatus.live")}
    </StatusBadge>
  );
}