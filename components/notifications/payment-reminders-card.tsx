"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { updatePaymentReminderSettingsAction } from "@/app/(dashboard)/settings/notifications/actions";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { toastSuccess } from "@/components/ui/toaster";

/** Saves at once. The switch always shows what is stored, so a refused change never looks saved. */
export function PaymentRemindersCard({ enabled, updatedAt }: { enabled: boolean; updatedAt: string | null }) {
  const t = useTranslations("reminders");
  const router = useRouter();
  const message = useActionMessage();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const call = useActionCall(setError);

  function change(next: boolean) {
    setError(null);
    startTransition(async () => {
      const res = await call(() => updatePaymentReminderSettingsAction({ enabled: next, expectedUpdatedAt: updatedAt }));
      if (!res) return;
      if (res.ok) toastSuccess(t(next ? "on" : "off"));
      else setError(message(res));
      if (res.ok || res.error === "stale") router.refresh();
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("settingsTitle")}</CardTitle>
        <CardDescription>{t("settingsHint")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>{t("ruleWait")}</li>
          <li>{t("ruleStop")}</li>
          <li>{t("ruleCap")}</li>
        </ul>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 shrink-0" checked={enabled} disabled={pending} onChange={(e) => change(e.target.checked)} />
          {t("toggle")}
        </label>
      </CardContent>
    </Card>
  );
}
