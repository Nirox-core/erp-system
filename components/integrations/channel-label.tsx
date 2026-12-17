"use client";

import { useTranslations } from "next-intl";

import type { ConnectorId } from "@/adapters/marketplace/types";
import { channelLabelKey } from "@/lib/marketplace/display";
import { cn } from "@/lib/utils";

export function ChannelLabel({
  channel,
  region,
  connectorId,
  className,
  showRegion = true,
}: {
  channel: string;
  region: string;
  connectorId?: ConnectorId | null;
  className?: string;
  showRegion?: boolean;
}) {
  const tc = useTranslations("channels");
  const key = channelLabelKey(channel, region, connectorId);
  const label = tc(key as "amazon");
  return (
    <span className={cn("inline-flex items-baseline gap-1", className)}>
      <span>{label}</span>
      {showRegion ? <span className="text-xs font-normal text-muted-foreground tabular-nums">{region}</span> : null}
    </span>
  );
}