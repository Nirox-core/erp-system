"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import type { ProductDTO } from "@/lib/catalog/dto";
import type { StockBatchDTO } from "@/lib/inventory/dto";

/** Expired / expiring soon / fresh, always with its text and how many days are left. */
export function ExpiryBadge({ batch }: { batch: Pick<StockBatchDTO, "status" | "daysLeft"> }) {
  const t = useTranslations("batches");
  if (batch.status === "expired") {
    return <StatusBadge tone="danger" className="tabular-nums">{t("expiredDays", { days: -batch.daysLeft })}</StatusBadge>;
  }
  if (batch.status === "expiring_soon") {
    return <StatusBadge tone="warning" className="tabular-nums">{t("expiresIn", { days: batch.daysLeft })}</StatusBadge>;
  }
  return <StatusBadge tone="success">{t("fresh")}</StatusBadge>;
}

/** "Expiry tracked" and "Buy when ordered" on the catalog table and drawer; the default mode stays quiet. */
export function StockingBadges({ product }: { product: Pick<ProductDTO, "trackExpiry" | "replenishmentMode"> }) {
  const t = useTranslations("batches");
  if (!product.trackExpiry && product.replenishmentMode !== "buy_when_ordered") return null;
  return (
    <span className="flex flex-wrap gap-1">
      {product.trackExpiry ? <StatusBadge tone="info">{t("tracked")}</StatusBadge> : null}
      {product.replenishmentMode === "buy_when_ordered" ? <StatusBadge tone="neutral">{t("mode.buy_when_ordered")}</StatusBadge> : null}
    </span>
  );
}
