"use client";

import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import type { ButtonProps } from "@/components/ui/button";
import { labelOutcome } from "@/lib/logistics/label-response";

/**
 * Opens the label route in a new tab. The route answers 409 while the label is still generating,
 * a PDF for local transport, or a redirect to a signed Storage URL. The probe never follows that
 * redirect (a cross-origin fetch would hit CORS); the browser follows it as a normal navigation.
 */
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
    const href = `/logistics/shipments/${shipmentId}/label`;
    // Opened inside the click so popup blockers allow it; navigated once the probe answers.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    const fail = (message: string) => {
      tab?.close();
      setLastError(message);
    };
    startTransition(async () => {
      try {
        const res = await fetch(href, { method: "GET", redirect: "manual", credentials: "same-origin", cache: "no-store" });
        const outcome = labelOutcome(res);
        if (outcome === "open") {
          if (tab) tab.location.replace(href);
          else window.location.assign(href);
          return;
        }
        if (outcome === "pending") {
          onPendingMessage();
          fail(t("labelPending"));
          return;
        }
        fail(t("labelUnavailable"));
      } catch (err) {
        console.error("[logistics] label fetch failed", err instanceof Error ? err.message : err);
        fail(t("labelUnavailable"));
      }
    });
  }

  return (
    <div className="space-y-1">
      <Button {...props} type="button" className="min-h-11" disabled={pending || !hasLabel} onClick={openLabel}>
        {t("downloadLabel")}
      </Button>
      {lastError ? <p role="status" className="text-xs text-muted-foreground">{lastError}</p> : null}
    </div>
  );
}
