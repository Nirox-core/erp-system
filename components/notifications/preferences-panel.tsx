"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { updateMyNotificationPreferencesAction } from "@/app/(dashboard)/settings/notifications/actions";
import { PushEnrollmentCard } from "@/components/notifications/push-enrollment-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import type { MyNotificationPreferences } from "@/lib/notifications/queries";
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENT_TYPES,
  eventRoles,
  type NotificationChannel,
  type NotificationEventType,
} from "@/lib/notifications/events";
import type { MembershipRole } from "@/types";

const CHANNEL_LABEL: Record<NotificationChannel, string> = {
  email: "channelEmail",
  slack: "channelSlack",
  telegram: "channelTelegram",
  web_push: "channelWebPush",
  whatsapp: "channelWhatsapp",
  sms: "channelSms",
};

const PREF_CHANNELS = NOTIFICATION_CHANNELS;

export function PreferencesPanel({
  prefs,
  role,
  pushSetup,
}: {
  prefs: MyNotificationPreferences;
  role: MembershipRole;
  pushSetup: { publicKey: string | null; subscriptions: { id: string; endpointHost: string; label: string | null }[] };
}) {
  const t = useTranslations("alerts");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [muted, setMuted] = useState(prefs.mutedChannels);
  const [chimeEnabled, setChimeEnabled] = useState(prefs.chimeEnabled);
  const [toastEnabled, setToastEnabled] = useState(prefs.toastEnabled);
  const [phone, setPhone] = useState(prefs.phoneE164 ?? "");
  const updatedAt = prefs.updatedAt;

  const eventTypes = useMemo(
    () =>
      NOTIFICATION_EVENT_TYPES.filter((ev) => {
        const roles = eventRoles(ev);
        if (roles.length === 0) {
          return role === "sales_rep" || role === "tenant_admin" || role === "operations_manager";
        }
        return roles.includes(role);
      }),
    [role]
  );

  function isChannelOn(event: NotificationEventType, channel: NotificationChannel): boolean {
    const list = muted[event] ?? [];
    return !list.includes(channel);
  }

  function toggleChannel(event: NotificationEventType, channel: NotificationChannel, on: boolean) {
    setMuted((prev) => {
      const cur = new Set(prev[event] ?? []);
      if (on) cur.delete(channel);
      else cur.add(channel);
      const next = { ...prev };
      if (cur.size === 0) delete next[event];
      else next[event] = [...cur] as NotificationChannel[];
      return next;
    });
  }

  function save() {
    startTransition(async () => {
      const typedMuted = Object.fromEntries(
        Object.entries(muted).map(([ev, channels]) => [
          ev,
          channels.filter((c): c is NotificationChannel => (NOTIFICATION_CHANNELS as readonly string[]).includes(c)),
        ])
      ) as Partial<Record<NotificationEventType, NotificationChannel[]>>;

      const result = await updateMyNotificationPreferencesAction({
        mutedChannels: typedMuted,
        chimeEnabled,
        toastEnabled,
        phoneE164: phone.trim() === "" ? null : phone.trim(),
        expectedUpdatedAt: updatedAt,
      });
      if (result.ok) {
        router.refresh();
        toastSuccess(tCommon("saved"));
      } else {
        if (result.error === "stale") router.refresh();
        reportError(result);
      }
    });
  }

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="text-base font-semibold">{t("preferencesTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("preferencesSubtitle")}</p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("inAppTitle")}</CardTitle>
          <CardDescription>{t("inAppSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <ToggleRow id="chime" label={t("chimeEnabled")} checked={chimeEnabled} onCheckedChange={setChimeEnabled} />
          <ToggleRow id="toast" label={t("toastEnabled")} checked={toastEnabled} onCheckedChange={setToastEnabled} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("matrixTitle")}</CardTitle>
          <CardDescription>{t("matrixSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">{t("matrixEvent")}</th>
                <th className="px-2 py-2 font-medium">{t("channelInApp")}</th>
                {PREF_CHANNELS.map((ch) => (
                  <th key={ch} className="px-2 py-2 font-medium">
                    {t(CHANNEL_LABEL[ch] as "channelEmail")}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {eventTypes.map((ev) => (
                <tr key={ev} className="border-b">
                  <td className="py-3 pr-3 align-top font-medium">{t(`eventTypes.${ev}` as "eventTypes.order.created")}</td>
                  <td className="px-2 py-3 align-top">
                    <span className="text-xs text-muted-foreground">{t("channelInAppAlways")}</span>
                  </td>
                  {PREF_CHANNELS.map((ch) => (
                    <td key={ch} className="px-2 py-3 align-top">
                      <input
                        type="checkbox"
                        className="size-6 cursor-pointer accent-[hsl(var(--tenant-accent))]"
                        checked={isChannelOn(ev, ch)}
                        onChange={(e) => toggleChannel(ev, ch, e.target.checked)}
                        aria-label={t("matrixToggle", { event: t(`eventTypes.${ev}` as "eventTypes.order.created"), channel: t(CHANNEL_LABEL[ch] as "channelEmail") })}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t("phoneTitle")}</CardTitle>
          <CardDescription>{t("phoneSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent>
          <Label htmlFor="phone" className="sr-only">
            {t("phoneLabel")}
          </Label>
          <Input
            id="phone"
            className="min-h-11 max-w-sm tabular-nums"
            placeholder={t("phonePlaceholder")}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            autoComplete="tel"
          />
        </CardContent>
      </Card>

      <PushEnrollmentCard publicKey={pushSetup.publicKey} subscriptions={pushSetup.subscriptions} />

      <div className="flex justify-end">
        <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={save}>
          {pending ? tCommon("saving") : tCommon("save")}
        </Button>
      </div>
    </div>
  );
}

function ToggleRow({
  id,
  label,
  checked,
  onCheckedChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  onCheckedChange: (v: boolean) => void;
}) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <Label htmlFor={id}>{label}</Label>
      <input
        id={id}
        type="checkbox"
        className="size-5 cursor-pointer accent-[hsl(var(--tenant-accent))]"
        checked={checked}
        onChange={(e) => onCheckedChange(e.target.checked)}
      />
    </div>
  );
}