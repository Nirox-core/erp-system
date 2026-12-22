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
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ChannelConfigDTO } from "@/lib/notifications/queries";
import { NOTIFICATION_CHANNELS, type NotificationChannel } from "@/lib/notifications/events";
import { NOTIFICATION_PROVIDERS, type NotificationProvider } from "@/lib/notifications/providers";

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
  const [provider, setProvider] = useState<string>("smtp");
  const [mode, setMode] = useState<"sandbox" | "live">("sandbox");
  const [displayName, setDisplayName] = useState("");
  const [targetJson, setTargetJson] = useState("{}");
  const [secretsJson, setSecretsJson] = useState("{}");
  const [updatedAt, setUpdatedAt] = useState<string | undefined>();

  useEffect(() => {
    if (config) {
      setChannel(config.channel as NotificationChannel);
      setProvider(config.provider);
      setMode(config.sandbox ? "sandbox" : "live");
      setDisplayName(config.displayName ?? "");
      setTargetJson(JSON.stringify(config.target ?? {}, null, 0));
      setSecretsJson("{}");
      setUpdatedAt(config.updatedAt);
    } else {
      setChannel("email");
      setProvider("smtp");
      setMode("sandbox");
      setDisplayName("");
      setTargetJson("{}");
      setSecretsJson("{}");
      setUpdatedAt(undefined);
    }
  }, [config, open]);

  const providers = NOTIFICATION_PROVIDERS[channel];

  function save() {
    let target: Record<string, string | number> = {};
    let secrets: Record<string, string> | undefined;
    try {
      target = JSON.parse(targetJson) as Record<string, string | number>;
      const parsedSecrets = JSON.parse(secretsJson) as Record<string, string>;
      if (Object.keys(parsedSecrets).length > 0) secrets = parsedSecrets;
    } catch {
      window.dispatchEvent(new CustomEvent("oms:toast", { detail: t("invalidJson") }));
      return;
    }
    startTransition(async () => {
      const result = await saveNotificationChannelAction({
        configId: config?.id,
        expectedUpdatedAt: updatedAt,
        channel,
        provider: provider as NotificationProvider,
        mode,
        displayName: displayName.trim() === "" ? null : displayName.trim(),
        target,
        secrets,
      });
      if (result.ok) {
        router.refresh();
        onOpenChange(false);
        window.dispatchEvent(new CustomEvent("oms:toast", { detail: tCommon("saved") }));
      } else reportError(result);
    });
  }

  function toggleStatus(status: "active" | "disabled") {
    if (!config) return;
    startTransition(async () => {
      const result = await setNotificationChannelStatusAction({
        configId: config.id,
        expectedUpdatedAt: config.updatedAt,
        status,
      });
      if (result.ok) router.refresh();
      else reportError(result);
    });
  }

  function remove() {
    if (!config) return;
    startTransition(async () => {
      const result = await removeNotificationChannelAction({
        configId: config.id,
        expectedUpdatedAt: config.updatedAt,
      });
      if (result.ok) {
        router.refresh();
        onOpenChange(false);
      } else reportError(result);
    });
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle>{config ? t("channelEdit") : t("channelAdd")}</SheetTitle>
          <SheetDescription>{t("channelDrawerSubtitle")}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto px-4 py-4">
          <fieldset disabled={pending} className="space-y-4">
            <div className="space-y-1.5">
              <Label>{t("channelType")}</Label>
              <Select value={channel} onValueChange={(v) => setChannel(v as NotificationChannel)} disabled={!!config}>
                <SelectTrigger className="min-h-11 cursor-pointer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {NOTIFICATION_CHANNELS.filter((c) => c !== "web_push").map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t("channelProvider")}</Label>
              <Select value={provider} onValueChange={setProvider} disabled={!!config}>
                <SelectTrigger className="min-h-11 cursor-pointer">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {providers.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>{t("channelMode")}</Label>
              <Select value={mode} onValueChange={(v) => setMode(v as "sandbox" | "live")}>
                <SelectTrigger className="min-h-11 cursor-pointer">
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
            <div className="space-y-1.5">
              <Label htmlFor="target">{t("channelTargetJson")}</Label>
              <textarea
                id="target"
                className="min-h-[120px] w-full rounded-md border bg-background px-3 py-2 font-mono text-xs"
                value={targetJson}
                onChange={(e) => setTargetJson(e.target.value)}
              />
            </div>
            {mode === "live" ? (
              <div className="space-y-1.5">
                <Label htmlFor="secrets">{t("channelSecretsJson")}</Label>
                <textarea
                  id="secrets"
                  className="min-h-[100px] w-full rounded-md border bg-background px-3 py-2 font-mono text-xs"
                  value={secretsJson}
                  onChange={(e) => setSecretsJson(e.target.value)}
                  placeholder='{"password":"..."}'
                />
                {config?.credentialsSet ? <p className="text-xs text-muted-foreground">{t("secretsOmitHint")}</p> : null}
              </div>
            ) : null}
          </fieldset>
        </div>
        <div className="space-y-2 border-t p-4">
          <Button type="button" className="min-h-11 w-full cursor-pointer" disabled={pending} onClick={save}>
            {pending ? tCommon("saving") : tCommon("save")}
          </Button>
          {config ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-10 flex-1 cursor-pointer" disabled={pending} onClick={() => toggleStatus("active")}>
                {t("channelEnable")}
              </Button>
              <Button type="button" variant="outline" className="min-h-10 flex-1 cursor-pointer" disabled={pending} onClick={() => toggleStatus("disabled")}>
                {t("channelDisable")}
              </Button>
              <Button type="button" variant="destructive" className="min-h-10 w-full cursor-pointer" disabled={pending} onClick={remove}>
                {tCommon("remove")}
              </Button>
            </div>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}