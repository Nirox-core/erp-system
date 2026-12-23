"use client";

import { Pencil } from "lucide-react";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { AlertRuleDrawer, type AlertRuleDraft } from "@/components/notifications/alert-rule-drawer";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CHANNEL_LABEL_KEY } from "@/lib/notifications/client-display";
import { isNotificationChannel, NOTIFICATION_EVENT_TYPES, type NotificationEventType } from "@/lib/notifications/events";
import type { AlertRuleDTO } from "@/lib/notifications/queries";

export function AlertRulesSection({ rules }: { rules: AlertRuleDTO[] }) {
  const t = useTranslations("alerts");
  const [openEvent, setOpenEvent] = useState<NotificationEventType | null>(null);
  // Every event is listed: without a saved row the built-in default applies (in-app only).
  const rows: AlertRuleDraft[] = useMemo(
    () =>
      NOTIFICATION_EVENT_TYPES.map(
        (eventType) =>
          rules.find((r) => r.eventType === eventType) ?? {
            eventType,
            enabled: true,
            inApp: true,
            channels: [],
            audienceRoles: [],
            bypassQuietHours: false,
          }
      ),
    [rules]
  );
  const active = rows.find((r) => r.eventType === openEvent) ?? null;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("rulesTitle")}</CardTitle>
          <CardDescription>{t("rulesSubtitle")}</CardDescription>
          <CardDescription>{t("ruleInAppHint")}</CardDescription>
        </CardHeader>
        <CardContent className="relative overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3">{t("matrixEvent")}</th>
                <th className="px-2 py-2">{t("ruleEnabled")}</th>
                <th className="px-2 py-2">{t("ruleInApp")}</th>
                <th className="px-2 py-2">{t("ruleChannels")}</th>
                <th className="px-2 py-2">{t("ruleBypassQuiet")}</th>
                <th className="py-2 pl-2">
                  <span className="sr-only">{t("ruleEdit")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((rule) => (
                <tr key={rule.eventType} className="border-b">
                  <td className="py-3 pr-3 font-medium">{t(`eventTypes.${rule.eventType}` as "eventTypes.order.created")}</td>
                  <td className="px-2 py-3 tabular-nums">{rule.enabled ? t("yes") : t("no")}</td>
                  <td className="px-2 py-3">{rule.inApp ? t("yes") : t("no")}</td>
                  <td className="px-2 py-3 text-xs text-muted-foreground">{rule.channels.map((c) => (isNotificationChannel(c) ? t(CHANNEL_LABEL_KEY[c]) : c)).join(", ") || "—"}</td>
                  <td className="px-2 py-3">{rule.bypassQuietHours ? t("yes") : t("no")}</td>
                  <td className="py-3 pl-2 text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-11 cursor-pointer"
                      aria-label={`${t("ruleEdit")}: ${t(`eventTypes.${rule.eventType}` as "eventTypes.order.created")}`}
                      onClick={() => setOpenEvent(rule.eventType)}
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
      <AlertRuleDrawer rule={active} open={!!active} onOpenChange={(o) => !o && setOpenEvent(null)} />
    </>
  );
}