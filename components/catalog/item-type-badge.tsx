"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { ItemKind } from "@/lib/catalog/schemas";
import { cn } from "@/lib/utils";

const TONE = { goods: "neutral", associated: "warning", service: "success", product: "info" } as const;

/** Selling item, Associated item, Service or Product: always the text, never only a colour. */
export function ItemTypeBadge({ itemKind, isBundle, className }: { itemKind: ItemKind; isBundle: boolean; className?: string }) {
  const t = useTranslations("catalog");
  const type = isBundle ? "product" : itemKind;
  return (
    <StatusBadge tone={TONE[type]} className={cn("font-normal", className)}>
      {t(`itemType.${type}`)}
    </StatusBadge>
  );
}
