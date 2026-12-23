"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition } from "react";

import {
  removeNotificationChannelAction,
  saveNotificationChannelAction,
  setNotificationChannelStatusAction,
} from "@/app/(dashboard)/settings/notifications/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import type { ChannelConfigDTO } from "@/lib/notifications/queries";
import { CHANNEL_LABEL_KEY } from "@/lib/notifications/client-display";
import { NOTIFICATION_CHANNELS, type NotificationChannel } from "@/lib/notifications/events";
import { NOTIFICATION_PROVIDERS, type NotificationProvider } from "@/lib/notifications/providers";

/** Settings each provider needs (mirrors lib/notifications/providers.ts, which validates them). */
const FIELDS: Record<NotificationProvider, { target: readonly string[]; secrets: readonly string[] }> = {
  smtp: { target: ["host", "port", "username", "from_address"], secrets: ["password"] },
  slack_webhook: { target: [], secrets: ["webhook_url"] },
  telegram_bot: { target: ["chat_id"], secrets: ["bot_token"] },
  vapid: { target: ["public_key", "subject"], secrets: ["private_key"] },
  whatsapp_cloud: { target: ["phone_number_id", "template_name", "language"], secrets: ["access_token"] },
  twilio: { target: ["account_sid", "from"], secrets: ["auth_token"] },
  msg91: { target: ["sender_id", "template_id"], secrets: ["auth_key"] },
};

export function ChannelConfigDrawer({
  open,
  config,
  onOpenChange,
}: {
  open: boolean;
  config: ChannelConfigDTO | null;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("alerts");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [channel, setChannel] = useState<NotificationChannel>("email");
  const [provider, setProvider] = useState<NotificationProvider>("smtp");
  const [mode, setMode] = useState<"sandbox" | "live">("sandbox");
  const [displayName, setDisplayName] = useState("");
  const [target, setTarget] = useState<Record<string, string>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string[] | undefined>>({});
  const [confirmRemove, setConfirmRemove] = useState(false);
  const configId = config?.id;

  // Reset only when the drawer opens on another record: a refresh must not wipe typed values.
  useEffect(() => {
    setErrors({});
    setSecrets({});
    setConfirmRemove(false);
    setChannel((config?.channel as NotificationChannel) ?? "email");
    setProvider((config?.provider as NotificationProvider) ?? "smtp");
    setMode(config && !config.sandbox ? "live" : "sandbox");
    setDisplayName(config?.displayName ?? "");
    setTarget(Object.fromEntries(Object.entries((config?.target ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)])));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configId, open]);

  const providers = NOTIFICATION_PROVIDERS[channel];
  const fields = FIELDS[provider];

  function changeChannel(next: NotificationChannel) {
    setChannel(next);
    setProvider(NOTIFICATION_PROVIDERS[next][0]);
    setTarget({});
    setSecrets({});
    setErrors({});
  }

  function save() {
    const filled = (values: Record<string, string>) => Object.entries(values).filter(([, v]) => v.trim() !== "").map(([k, v]) => [k, v.trim()] as const);
    const targetValues: Record<string, string | number> = Object.fromEntries(filled(target).map(([k, v]) => [k, k === "port" ? Number(v) : v]));
    const secretValues = Object.fromEntries(filled(secrets));
    startTransition(async () => {
      const result = await saveNotificationChannelAction({
        configId: config?.id,
        expectedUpdatedAt: config?.updatedAt,
        channel,
        provider,
        mode,
        displayName: displayName.trim() === "" ? null : displayName.trim(),
        target: targetValues,
        secrets: mode === "live" && Object.keys(secretValues).length > 0 ? secretValues : undefined,
      });
      if (result.ok) {
        router.refresh();
        onOpenChange(false);
        toastSuccess(tCommon("saved"));
      } else {
        setErrors(result.fieldErrors ?? {});
        if (result.error === "stale") router.refresh();
        reportError(result);
      }
    });
  }

  function toggleStatus(status: "active" | "disabled") {
    if (!config) return;
    startTransition(async () => {
      const result = await setNotificationChannelStatusAction({ configId: config.id, expectedUpdatedAt: config.updatedAt, status });
      if (result.ok) {
        router.refresh();
        toastSuccess(tCommon("saved"));
      } else {
        if (result.error === "stale") router.refresh();
        reportError(result);
      }
    });
  }

  function remove() {
    if (!config) return;
    if (!confirmRemove) {
      setConfirmRemove(true);
      return;
    }
    startTransition(async () => {
      const result = await removeNotificationChannelAction({ configId: config.id, expectedUpdatedAt: config.updatedAt });
      if (result.ok) {
        router.refresh();
        onOpenChange(false);
        toastSuccess(tCommon("saved"));
      } else {
        if (result.error === "stale") router.refresh();
        reportError(result);
      }
    });
  }

  function field(group: "target" | "secrets", name: string) {
    const values = group === "target" ? target : secrets;
    const setValues = group === "target" ? setTarget : setSecrets;
    const id = `channel-${group}-${name}`;
    const error = errors[`${group}.${name}`];
    return (
      <div key={id} className="space-y-1.5">
        <Label htmlFor={id}>{t(`fields.${name}` as "fields.host")}</Label>
        <Input
          id={id}
          type={group === "secrets" ? "password" : "text"}
          autoComplete="off"
          className="min-h-11"
          value={values[name] ?? ""}
          aria-invalid={!!error}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))}
        />
        {error ? (
          <p id={`${id}-error`} className="text-xs text-destructive">
            {error.join(" ")}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle>{config ? t("channelEdit") : t("channelAdd")}</SheetTitle>
          <SheetDescription>{t("channelDrawerSubtitle")}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto py-4">
          <fieldset disabled={pending} className="space-y-4">
            {config ? (
              <p className="text-sm text-muted-foreground" role="status">
                {config.status === "active" ? t("statusActive") : t("statusDisabled")}
              </p>
            ) : null}
            <div className="space-y-1.5">
              <Label id="channel-type">{t("channelType")}</Label>
              <Select value={channel} onValueChange={(v) => changeChannel(v as NotificationChannel)} disabled={!!config}>
                <SelectTrigger aria-labelledby="channel-type" className="min-h-11 cursor-pointer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {NOTIFICATION_CHANNELS.map((c) => (
                    <SelectItem key={c} value={c}>
                      {t(CHANNEL_LABEL_KEY[c])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label id="channel-provider">{t("channelProvider")}</Label>
              <Select value={provider} onValueChange={(v) => setProvider(v as NotificationProvider)} disabled={!!config}>
                <SelectTrigger aria-labelledby="channel-provider" className="min-h-11 cursor-pointer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {providers.map((p) => (
                    <SelectItem key={p} value={p}>
                      {t(`providers.${p}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label id="channel-mode">{t("channelMode")}</Label>
              <Select value={mode} onValueChange={(v) => setMode(v as "sandbox" | "live")} disabled={!!config}>
                <SelectTrigger aria-labelledby="channel-mode" className="min-h-11 cursor-pointer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="sandbox">{t("modeSandbox")}</SelectItem>
                  <SelectItem value="live">{t("modeLive")}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="displayName">{t("channelDisplayName")}</Label>
              <Input id="displayName" className="min-h-11" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </div>
            {fields.target.map((name) => field("target", name))}
            {mode === "live" ? (
              <>
                {fields.secrets.map((name) => field("secrets", name))}
                {config?.credentialsSet ? <p className="text-xs text-muted-foreground">{t("secretsOmitHint")}</p> : null}
              </>
            ) : null}
          </fieldset>
        </div>
        <div className="space-y-2 border-t pt-4">
          <Button type="button" className="min-h-11 w-full cursor-pointer" disabled={pending} onClick={save}>
            {pending ? tCommon("saving") : tCommon("save")}
          </Button>
          {config ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11 flex-1 cursor-pointer"
                disabled={pending}
                onClick={() => toggleStatus(config.status === "active" ? "disabled" : "active")}
              >
                {config.status === "active" ? t("channelDisable") : t("channelEnable")}
              </Button>
              <Button type="button" variant="destructive" className="h-auto min-h-11 w-full cursor-pointer whitespace-normal" disabled={pending} onClick={remove}>
                {confirmRemove ? t("channelRemoveConfirm") : tCommon("remove")}
              </Button>
            </div>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
