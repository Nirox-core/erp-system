"use client";

import { useTranslations } from "next-intl";
import { useCallback } from "react";

import { StatusBadge } from "@/components/status-badge";
import { channelLabelKey } from "@/lib/marketplace/display";
import type { StoreStockStatus } from "@/lib/marketplace/stock-status";
import type { StoreOption } from "@/lib/marketplace/store-dto";

/** One line for pickers: a manual store's name, or the translated channel with its region. */
export function useStoreLabel(): (store: StoreOption) => string {
  const t = useTranslations("stores");
  const tc = useTranslations("channels");
  return useCallback(
    (store) => {
      if (store.kind === "manual") return store.name;
      const channel = `${store.name ?? tc(channelLabelKey(store.channel, store.region, store.connectorId) as "amazon")} · ${store.region}`;
      return store.sandbox ? t("sandboxChannel", { name: channel }) : channel;
    },
    [t, tc]
  );
}

const TONE = {
  not_checked: "neutral",
  out_of_stock: "danger",
  too_many: "danger",
  mismatch: "warning",
  low_stock: "warning",
  fewer: "info",
  ok: "success",
} as const satisfies Record<StoreStockStatus, string>;

export function StoreStockBadge({ status }: { status: StoreStockStatus }) {
  const t = useTranslations("stores");
  return <StatusBadge tone={TONE[status]}>{t(`status.${status}`)}</StatusBadge>;
}
