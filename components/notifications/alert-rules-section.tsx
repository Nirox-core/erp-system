"use client";

import { Pencil } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { AlertRuleDrawer } from "@/components/notifications/alert-rule-drawer";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { AlertRuleDTO } from "@/lib/notifications/queries";

export function AlertRulesSection({ rules }: { rules: AlertRuleDTO[] }) {
  const t = useTranslations("alerts");
  const [openId, setOpenId] = useState<string | null>(null);
  const active = rules.find((r) => r.id === openId) ?? null;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("rulesTitle")}</CardTitle>
          <CardDescription>{t("rulesSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3">{t("matrixEvent")}</th>
                <th className="px-2 py-2">{t("ruleEnabled")}</th>
                <th className="px-2 py-2">{t("ruleInApp")}</th>
                <th className="px-2 py-2">{t("ruleChannels")}</th>
                <th className="px-2 py-2">{t("ruleBypassQuiet")}</th>
                <th className="py-2 pl-2" />
              </tr>
            </thead>
            <tbody>
              {rules.map((rule) => (
                <tr key={rule.id} className="border-b">
                  <td className="py-3 pr-3 font-medium">{t(`eventTypes.${rule.eventType}` as "eventTypes.order.created")}</td>
                  <td className="px-2 py-3 tabular-nums">{rule.enabled ? t("yes") : t("no")}</td>
                  <td className="px-2 py-3">{rule.inApp ? t("yes") : t("no")}</td>
                  <td className="px-2 py-3 text-xs text-muted-foreground">{rule.channels.join(", ") || "—"}</td>
                  <td className="px-2 py-3">{rule.bypassQuietHours ? t("yes") : t("no")}</td>
                  <td className="py-3 pl-2 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-11 cursor-pointer"
                      aria-label={t("ruleEdit")}
                      onClick={() => setOpenId(rule.id)}
                    >
                      <Pencil className="size-4" aria-hidden="true" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>
      <AlertRuleDrawer rule={active} open={!!active} onOpenChange={(o) => !o && setOpenId(null)} />
    </>
  );
}