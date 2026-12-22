"use client";

import { useTranslations } from "next-intl";
import { useTransition } from "react";

import { simulateNotificationAction } from "@/app/(dashboard)/settings/notifications/actions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useActionErrorToast } from "@/components/ui/toaster";

type Scenario = "order_drop" | "order_burst" | "sla_warning" | "low_stock" | "quote_accepted";

const SCENARIOS: { id: Scenario; count?: number }[] = [
  { id: "order_drop" },
  { id: "order_burst", count: 6 },
  { id: "sla_warning" },
  { id: "low_stock" },
  { id: "quote_accepted" },
];

export function SandboxSimulatorPanel() {
  const t = useTranslations("alerts");
  const [pending, startTransition] = useTransition();
  const reportError = useActionErrorToast();

  function run(scenario: Scenario, count?: number) {
    startTransition(async () => {
      const result = await simulateNotificationAction({ scenario, channel: "amazon", count });
      if (result.ok) {
        window.dispatchEvent(new CustomEvent("oms:toast", { detail: t("simulatorSuccess", { count: result.data.emitted }) }));
      } else reportError(result);
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("simulatorTitle")}</CardTitle>
        <CardDescription>{t("simulatorSubtitle")}</CardDescription>
      </CardHeader>
      <CardContent>
        <fieldset disabled={pending} className="flex flex-wrap gap-2">
          {SCENARIOS.map((s) => (
            <Button
              key={s.id}
              type="button"
              variant="outline"
              className="min-h-11 cursor-pointer"
              onClick={() => run(s.id, s.count)}
            >
              {t(`simulator.${s.id}` as "simulator.order_drop")}
            </Button>
          ))}
        </fieldset>
      </CardContent>
    </Card>
  );
}