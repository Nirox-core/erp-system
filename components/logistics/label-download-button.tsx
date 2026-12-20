"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import type { ButtonProps } from "@/components/ui/button";

/** Opens label URL; surfaces HTTP 409 (still generating) without throwing. */
export function LabelDownloadButton({
  shipmentId,
  hasLabel,
  onPendingMessage,
  ...props
}: {
  shipmentId: string;
  hasLabel: boolean;
  onPendingMessage: () => void;
} & ButtonProps) {
  const t = useTranslations("logistics");
  const [pending, startTransition] = useTransition();
  const [lastError, setLastError] = useState<string | null>(null);

  function openLabel() {
    setLastError(null);
    startTransition(async () => {
      const href = `/logistics/shipments/${shipmentId}/label`;
      try {
        const res = await fetch(href, { method: "GET", redirect: "manual", credentials: "same-origin" });
        if (res.status === 409) {
          onPendingMessage();
          setLastError(t("labelPending"));
          return;
        }
        if (res.status === 302) {
          const loc = res.headers.get("location");
          if (loc) window.open(loc, "_blank", "noopener,noreferrer");
          else window.open(href, "_blank", "noopener,noreferrer");
          return;
        }
        if (res.ok) {
          window.open(href, "_blank", "noopener,noreferrer");
          return;
        }
        setLastError(t("labelPending"));
      } catch (err) {
        console.error("[logistics] label fetch failed", err instanceof Error ? err.message : err);
        setLastError(t("labelPending"));
      }
    });
  }

  return (
    <div className="space-y-1">
      <Button type="button" className="min-h-11" disabled={pending || !hasLabel} onClick={openLabel} {...props}>
        {t("downloadLabel")}
      </Button>
      {lastError ? <p className="text-xs text-muted-foreground">{lastError}</p> : null}
    </div>
  );
}