"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useTransition } from "react";

import { Button } from "@/components/ui/button";

/** After opening the link in the confirmation email. */
export function CheckAgainButton() {
  const t = useTranslations("onboarding");
  const router = useRouter();
  const [checking, startChecking] = useTransition();
  return (
    <Button type="button" className="min-h-11 cursor-pointer" disabled={checking} onClick={() => startChecking(() => router.refresh())}>
      {checking ? t("confirmChecking") : t("confirmCheckAgain")}
    </Button>
  );
}
