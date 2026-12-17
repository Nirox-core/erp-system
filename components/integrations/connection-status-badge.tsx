"use client";

import { useTranslations } from "next-intl";

import { StatusBadge } from "@/components/status-badge";
import { connectionStatusLabelKey, connectionStatusTone } from "@/lib/marketplace/display";
import type { ConnectionStatus } from "@/lib/marketplace/dto";

export function ConnectionStatusBadge({ status, mode }: { status: ConnectionStatus; mode: "sandbox" | "live" }) {
  const t = useTranslations("integrations");
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <StatusBadge tone={connectionStatusTone(status)}>{t(connectionStatusLabelKey(status))}</StatusBadge>
      <StatusBadge tone={mode === "sandbox" ? "info" : "neutral"}>{t(mode === "sandbox" ? "modeSandbox" : "modeLive")}</StatusBadge>
    </span>
  );
}