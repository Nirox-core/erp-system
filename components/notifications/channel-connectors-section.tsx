"use client";

import { Plus, Settings2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState } from "react";

import { ChannelConfigDrawer } from "@/components/notifications/channel-config-drawer";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { StatusBadge } from "@/components/status-badge";
import type { ChannelConfigDTO } from "@/lib/notifications/queries";
import { CHANNEL_LABEL_KEY, isNotificationProvider } from "@/lib/notifications/client-display";
import { isMeteredChannel, isNotificationChannel } from "@/lib/notifications/events";

export type MeteredQuotaView = { used: number; limit: number | null };

export function ChannelConnectorsSection({
  channels,
  meteredQuota,
}: {
  channels: ChannelConfigDTO[];
  meteredQuota: MeteredQuotaView;
}) {
  const t = useTranslations("alerts");
  const tCommon = useTranslations("common");
  const channelName = (c: string) => (isNotificationChannel(c) ? t(CHANNEL_LABEL_KEY[c]) : c);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  // Derived, so a server refresh (status change, stale token) reaches the open drawer.
  const edit = channels.find((c) => c.id === editId) ?? null;

  const meterPct =
    meteredQuota.limit && meteredQuota.limit > 0
      ? Math.min(100, Math.round((meteredQuota.used / meteredQuota.limit) * 100))
      : null;

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="text-base">{t("channelsTitle")}</CardTitle>
            <CardDescription>{t("channelsSubtitle")}</CardDescription>
          </div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 cursor-pointer"
            onClick={() => {
              setEditId(null);
              setDrawerOpen(true);
            }}
          >
            <Plus className="mr-2 size-4" aria-hidden="true" />
            {t("channelAdd")}
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="rounded-md border p-3">
            <p className="text-sm font-medium">{t("meteredQuotaTitle")}</p>
            <p className="text-xs text-muted-foreground">{t("meteredQuotaSubtitle")}</p>
            <p className="mt-2 text-sm tabular-nums">
              {t("meteredQuotaUsage", { used: meteredQuota.used, limit: meteredQuota.limit ?? tCommon("unlimited") })}
            </p>
            {meterPct !== null ? <Progress value={meterPct} label={t("meteredQuotaTitle")} className="mt-2 h-2" /> : null}
          </div>
          <ul className="grid gap-3 sm:grid-cols-2">
            {channels.map((ch) => (
              <li key={ch.id} className="flex flex-col rounded-lg border p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="font-medium">{ch.displayName ?? channelName(ch.channel)}</p>
                    <p className="text-xs text-muted-foreground">
                      {isNotificationProvider(ch.provider) ? t(`providers.${ch.provider}`) : ch.provider} · {ch.sandbox ? t("modeSandbox") : t("modeLive")}
                    </p>
                  </div>
                  <StatusBadge tone={ch.status === "active" ? "success" : "neutral"}>
                    {ch.status === "active" ? t("statusActive") : t("statusDisabled")}
                  </StatusBadge>
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  {ch.credentialsSet ? t("credentialsSet") : t("credentialsMissing")}
                </p>
                {Object.keys(ch.credentialsPreview).length > 0 ? (
                  <ul className="mt-1 space-y-0.5 text-xs tabular-nums text-muted-foreground">
                    {Object.entries(ch.credentialsPreview).map(([k, v]) => (
                      <li key={k}>
                        {k}: {v}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {ch.lastErrorCode ? (
                  <p className="mt-2 text-xs text-destructive">{ch.lastErrorCode}</p>
                ) : null}
                {isNotificationChannel(ch.channel) && isMeteredChannel(ch.channel) ? (
                  <p className="mt-1 text-[10px] uppercase text-muted-foreground">{t("meteredChannel")}</p>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3 min-h-10 w-full cursor-pointer"
                  onClick={() => {
                    setEditId(ch.id);
                    setDrawerOpen(true);
                  }}
                >
                  <Settings2 className="mr-2 size-4" aria-hidden="true" />
                  {t("channelConfigure")}
                </Button>
              </li>
            ))}
          </ul>
          {channels.length === 0 ? <p className="text-sm text-muted-foreground">{t("channelsEmpty")}</p> : null}
        </CardContent>
      </Card>
      <ChannelConfigDrawer open={drawerOpen} config={edit} onOpenChange={setDrawerOpen} />
    </>
  );
}