"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";

type Tone = "neutral" | "info" | "success" | "warning" | "danger";
import type { ShipmentListItem, ShipmentStatus } from "@/lib/logistics/dto";
import type { ShippingMode } from "@/lib/logistics/routing";

export function shipmentStatusTone(status: ShipmentStatus): Tone {
  switch (status) {
    case "delivered":
      return "success";
    case "ndr":
    case "failed":
    case "lost":
      return "danger";
    case "cancelled":
      return "neutral";
    case "rto_in_transit":
    case "rto_delivered":
    case "rto_received":
      return "warning";
    case "out_for_delivery":
    case "pickup_scheduled":
    case "picked_up":
    case "in_transit":
      return "info";
    default:
      return "neutral";
  }
}

export function ShipmentStatusBadge({ status }: { status: ShipmentStatus }) {
  const t = useTranslations("logistics.status");
  return <StatusBadge tone={shipmentStatusTone(status)}>{t(status)}</StatusBadge>;
}

export function RouteBadge({ route }: { route: ShipmentListItem["route"] }) {
  const t = useTranslations("logistics");
  if (route === "marketplace") return <StatusBadge tone="info">{t("routeMarketplace")}</StatusBadge>;
  if (route === "manual") return <StatusBadge tone="neutral">{t("routeManual")}</StatusBadge>;
  return <StatusBadge tone="neutral">{t("routeCourier")}</StatusBadge>;
}

export function ShippingModeBadge({ mode }: { mode: ShippingMode }) {
  const t = useTranslations("logistics");
  return (
    <StatusBadge tone={mode === "marketplace_managed" ? "info" : "neutral"}>
      {mode === "marketplace_managed" ? t("shippingMarketplace") : t("shippingSelfShip")}
    </StatusBadge>
  );
}

export function CourierConnectionStatusBadge({
  status,
  sandbox,
}: {
  status: "pending" | "connected" | "sandbox" | "error" | "disconnected";
  sandbox: boolean;
}) {
  const t = useTranslations("logistics");
  const label =
    status === "connected"
      ? t("statusConnected")
      : status === "sandbox"
        ? t("statusSandbox")
        : status === "error"
          ? t("statusError")
          : status === "disconnected"
            ? t("statusDisconnected")
            : t("statusPending");
  const tone: Tone =
    status === "error" ? "danger" : status === "connected" || status === "sandbox" ? "success" : "neutral";
  return (
    <span className="inline-flex flex-wrap gap-1">
      <StatusBadge tone={tone}>{label}</StatusBadge>
      {sandbox ? <StatusBadge tone="info">{t("modeSandbox")}</StatusBadge> : <StatusBadge tone="neutral">{t("modeLive")}</StatusBadge>}
    </span>
  );
}