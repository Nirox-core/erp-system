"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";

/** After opening the link in the confirmation email. Still here after a check means: not confirmed yet. */
export function CheckAgainButton() {
  const t = useTranslations("onboarding");
  const tErrors = useTranslations("errors");
  const router = useRouter();
  const [checking, startChecking] = useTransition();
  const [result, setResult] = useState<"checked" | "offline" | null>(null);

  function check() {
    if (!navigator.onLine) return setResult("offline");
    setResult("checked");
    startChecking(() => router.refresh());
  }

  return (
    <div className="space-y-2">
      <Button type="button" className="min-h-11 cursor-pointer" disabled={checking} onClick={check}>
        {checking ? t("confirmChecking") : t("confirmCheckAgain")}
      </Button>
      <p className="text-sm" role="status">
        {checking || !result ? "" : result === "offline" ? tErrors("noReply") : t("confirmNotYet")}
      </p>
    </div>
  );
}
