"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { resendConfirmationAction, type ResendResult } from "@/app/onboarding/actions";
import { Button } from "@/components/ui/button";

/** For an account whose confirmation email got lost: ask for another one, or look again after opening the link. */
export function ConfirmEmailActions() {
  const t = useTranslations("onboarding");
  const router = useRouter();
  const [sending, startSending] = useTransition();
  const [checking, startChecking] = useTransition();
  const [result, setResult] = useState<ResendResult | null>(null);

  return (
    <div className="mt-3 space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="min-h-11 cursor-pointer" disabled={checking} onClick={() => startChecking(() => router.refresh())}>
          {checking ? t("confirmChecking") : t("confirmCheckAgain")}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 cursor-pointer"
          disabled={sending}
          onClick={() => startSending(async () => setResult(await resendConfirmationAction()))}
        >
          {sending ? t("confirmResending") : t("confirmResend")}
        </Button>
      </div>
      <p className="text-sm" role="status">
        {result ? t(`confirmResend_${result}`) : ""}
      </p>
    </div>
  );
}
