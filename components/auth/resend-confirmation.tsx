"use client";

import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { resendConfirmationAction, type ResendResult } from "@/app/(auth)/actions";
import { Button } from "@/components/ui/button";

/** For an account whose confirmation email got lost or ran out. */
export function ResendConfirmation({ email }: { email: string }) {
  const t = useTranslations("auth");
  const [sending, startSending] = useTransition();
  const [result, setResult] = useState<ResendResult | null>(null);
  async function send(): Promise<ResendResult> {
    try {
      return await resendConfirmationAction(email);
    } catch (err) {
      console.warn("[auth] confirmation email request failed", err); // offline: say so here, not on an error page
      return "failed";
    }
  }
  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="outline"
        className="min-h-11 cursor-pointer"
        disabled={sending}
        onClick={() => startSending(async () => setResult(await send()))}
      >
        {sending ? t("resending") : t("resend")}
      </Button>
      <p className="text-sm" role="status">
        {result ? t(`resend_${result}`) : ""}
      </p>
    </div>
  );
}
