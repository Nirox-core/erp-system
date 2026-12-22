"use client";

import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { changePlanAction } from "@/app/(dashboard)/settings/billing/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { PlanSwitchBlockedReason } from "@/lib/tenant/plan-rules";

export type PlanCardView = {
  code: string;
  name: string;
  priceLabel: string;
  limitLines: string[];
  current: boolean;
  canSwitch: boolean;
  switchBlockedReason: PlanSwitchBlockedReason | null;
};

export function PlanSwitcher({ plans }: { plans: PlanCardView[] }) {
  const t = useTranslations("billing");
  const tErrors = useTranslations("errors");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const [confirm, setConfirm] = useState<PlanCardView | null>(null);

  function blockedLabel(reason: PlanSwitchBlockedReason | null): string {
    switch (reason) {
      case "current":
        return t("current");
      case "downgrade_blocked":
        return tErrors("plan_downgrade_blocked");
      case "live_billing_required":
        return t("livePendingTitle");
      case "platform_managed":
        return t("platformManagedPlan");
      case "no_subscription":
        return t("noSubscriptionPlan");
      default:
        return t("choose", { plan: "" });
    }
  }

  function choose(code: string) {
    setBusy(code);
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await changePlanAction({ planCode: code });
      setBusy(null);
      if (result.ok) setNotice(t("changed"));
      else setError(message(result));
    });
  }

  return (
    <div className="space-y-3">
      <div aria-live="polite">
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        {notice ? <Alert variant="success">{notice}</Alert> : null}
      </div>
      <ul className="grid gap-4 md:grid-cols-3">
        {plans.map((plan) => {
          const disabled = !plan.canSwitch || plan.current || busy !== null;
          const label =
            plan.current || plan.switchBlockedReason === "current"
              ? t("current")
              : !plan.canSwitch
                ? blockedLabel(plan.switchBlockedReason)
                : busy === plan.code
                  ? t("switching")
                  : t("choose", { plan: plan.name });
          return (
            <li
              key={plan.code}
              className={
                plan.current
                  ? "flex flex-col rounded-lg border border-[hsl(var(--tenant-accent))] p-4"
                  : "flex flex-col rounded-lg border p-4"
              }
            >
              <p className="text-sm font-semibold">{plan.name}</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">
                {plan.priceLabel}
                <span className="text-sm font-normal text-muted-foreground"> {t("perMonth")}</span>
              </p>
              <ul className="mt-3 flex-1 space-y-1 text-sm text-muted-foreground">
                {plan.limitLines.map((line) => (
                  <li key={line} className="tabular-nums">
                    {line}
                  </li>
                ))}
              </ul>
              <Button
                type="button"
                variant={plan.current ? "outline" : "default"}
                className="mt-4 h-auto min-h-11 w-full cursor-pointer whitespace-normal py-2 text-center"
                disabled={disabled}
                title={!plan.canSwitch ? blockedLabel(plan.switchBlockedReason) : undefined}
                onClick={() => {
                  if (plan.canSwitch && !plan.current) setConfirm(plan);
                }}
              >
                {label}
              </Button>
            </li>
          );
        })}
      </ul>

      <Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <DialogContent className="space-y-4 p-5">
          <DialogTitle className="text-base font-semibold">{t("confirmTitle", { plan: confirm?.name ?? "" })}</DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            {t("confirmBody", { price: confirm?.priceLabel ?? "" })}
          </DialogDescription>
          <ul className="space-y-1 text-sm tabular-nums">
            {confirm?.limitLines.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setConfirm(null)}>
              {tCommon("cancel")}
            </Button>
            <Button
              type="button"
              className="min-h-11 cursor-pointer"
              onClick={() => {
                const target = confirm;
                setConfirm(null);
                if (target) choose(target.code);
              }}
            >
              {t("confirmAction")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}