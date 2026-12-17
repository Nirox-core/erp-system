"use client";

import { Plus } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import type { ConnectorId } from "@/adapters/marketplace/types";
import type { ConnectionDTO, ConnectorCatalogEntry } from "@/lib/marketplace/dto";
import { formatDateTime, formatNumber, formatRelative } from "@/lib/format";

import { ChannelLabel } from "./channel-label";
import { ConnectionDrawer } from "./connection-drawer";
import { ConnectionStatusBadge } from "./connection-status-badge";

type Warehouse = { id: string; code: string; name: string };

function packOrder(countryCode: string): ("IN" | "GLOBAL")[] {
  return countryCode === "IN" ? ["IN", "GLOBAL"] : ["GLOBAL", "IN"];
}

function connectorsByPack(catalog: ConnectorCatalogEntry[], pack: "IN" | "GLOBAL") {
  return catalog.filter((c) => c.id !== "sandbox_simulator" && c.packs.includes(pack));
}

export function ConnectionsHub({
  connections,
  catalog,
  warehouses,
  channelUsage,
  countryCode,
  canManage,
  sandboxWorkspace,
  nowMs,
}: {
  connections: ConnectionDTO[];
  catalog: ConnectorCatalogEntry[];
  warehouses: Warehouse[];
  channelUsage: { used: number; limit: number | null } | null;
  countryCode: string;
  canManage: boolean;
  sandboxWorkspace: boolean;
  nowMs: number;
}) {
  const t = useTranslations("integrations");
  const tBilling = useTranslations("billing");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const openId = searchParams.get("connectionId");
  const createConnector = searchParams.get("connector") as ConnectorId | null;

  const [drawerCreate, setDrawerCreate] = useState<ConnectorCatalogEntry | null>(null);

  const connectionById = useMemo(() => new Map(connections.map((c) => [c.id, c])), [connections]);
  const openConnection = openId ? (connectionById.get(openId) ?? null) : null;

  const connectorForEdit = useMemo(() => {
    if (openConnection?.connectorId) return catalog.find((c) => c.id === openConnection.connectorId) ?? null;
    return null;
  }, [catalog, openConnection]);

  const createEntry = canManage ? (drawerCreate ?? (createConnector ? (catalog.find((c) => c.id === createConnector) ?? null) : null)) : null;

  function openConnectionDrawer(id: string) {
    const next = new URLSearchParams(searchParams.toString());
    next.set("connectionId", id);
    next.delete("connector");
    router.push(`/integrations?${next.toString()}`);
  }

  function closeDrawer() {
    setDrawerCreate(null);
    const next = new URLSearchParams(searchParams.toString());
    next.delete("connectionId");
    next.delete("connector");
    router.push(`/integrations?${next.toString()}`);
  }

  function startCreate(entry: ConnectorCatalogEntry) {
    setDrawerCreate(entry);
    const next = new URLSearchParams(searchParams.toString());
    next.delete("connectionId");
    next.set("connector", entry.id);
    router.push(`/integrations?${next.toString()}`);
  }

  const packs = packOrder(countryCode);
  const usagePct =
    channelUsage && channelUsage.limit !== null && channelUsage.limit > 0
      ? Math.round((channelUsage.used / channelUsage.limit) * 100)
      : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("hubTitle")}</h1>
          <p className="text-sm text-muted-foreground">{t("hubSubtitle")}</p>
        </div>
        {canManage ? (
          <Button
            type="button"
            className="min-h-11"
            variant="outline"
            onClick={() => startCreate(catalog.find((c) => c.id === "sandbox_simulator") ?? catalog[0])}
          >
            <Plus className="size-4" aria-hidden="true" />
            {t("addConnection")}
          </Button>
        ) : null}
      </div>

      {channelUsage ? (
        <Card className="shadow-none">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t("channelQuota")}</CardTitle>
            <CardDescription>{t("channelQuotaHint")}</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <span>{tBilling("metrics.channels")}</span>
              <span className="text-muted-foreground tabular-nums">
                {channelUsage.limit === null
                  ? tBilling("ofUnlimited", { used: formatNumber(channelUsage.used, locale) })
                  : tBilling("of", {
                      used: formatNumber(channelUsage.used, locale),
                      limit: formatNumber(channelUsage.limit, locale),
                    })}
              </span>
            </div>
            {usagePct !== null ? (
              <Progress value={Math.min(usagePct, 100)} label={tBilling("metrics.channels")} className="mt-2 h-2" />
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      {packs.map((pack) => (
        <section key={pack} className="space-y-3">
          <h2 className="text-sm font-medium">{pack === "IN" ? t("packIndia") : t("packGlobal")}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {connectorsByPack(catalog, pack).map((entry) => {
              const linked = connections.filter((c) => c.connectorId === entry.id);
              return (
                <Card key={entry.id} className="shadow-none">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">
                      <ChannelLabel channel={entry.family} region={entry.regions[0]} connectorId={entry.id} showRegion={entry.regions.length > 1} />
                    </CardTitle>
                    <CardDescription>{t(`connectorHint.${entry.id}` as "connectorHint.amazon_in")}</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {linked.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t("notConnected")}</p>
                    ) : (
                      <ul className="space-y-2">
                        {linked.map((c) => (
                          <li key={c.id}>
                            <button
                              type="button"
                              className="flex w-full min-h-11 cursor-pointer flex-col gap-1 rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-accent"
                              onClick={() => openConnectionDrawer(c.id)}
                            >
                              <span className="flex items-center justify-between gap-2">
                                <span className="font-medium tabular-nums">{c.region}</span>
                                <ConnectionStatusBadge status={c.status} mode={c.mode} />
                              </span>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {c.lastSyncAt
                                  ? t("lastSynced", { when: formatRelative(c.lastSyncAt, nowMs, locale) })
                                  : t("neverSynced")}
                              </span>
                              {canManage && c.lastErrorCode ? (
                                <span className="text-xs text-amber-700 dark:text-amber-400">{c.lastErrorCode}</span>
                              ) : null}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {canManage ? (
                      <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => startCreate(entry)}>
                        {linked.length > 0 ? t("addAnother") : t("connect")}
                      </Button>
                    ) : null}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </section>
      ))}

      <section className="space-y-2">
        <h2 className="text-sm font-medium">{t("allConnections")}</h2>
        <ul className="divide-y rounded-md border">
          {connections.length === 0 ? (
            <li className="px-4 py-6 text-sm text-muted-foreground">{t("noConnections")}</li>
          ) : (
            connections.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className="flex w-full min-h-11 cursor-pointer items-center justify-between gap-3 px-4 py-3 text-left text-sm hover:bg-accent"
                  onClick={() => openConnectionDrawer(c.id)}
                >
                  <ChannelLabel channel={c.channel} region={c.region} connectorId={c.connectorId} />
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {c.lastSyncAt ? formatDateTime(c.lastSyncAt, locale) : t("neverSynced")}
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>
      </section>

      <ConnectionDrawer
        open={Boolean(openConnection || createEntry)}
        mode={openConnection ? "edit" : createEntry ? "create" : "closed"}
        connector={openConnection ? connectorForEdit : createEntry}
        connection={openConnection}
        warehouses={warehouses}
        canManage={canManage}
        sandboxWorkspace={sandboxWorkspace}
        onClose={closeDrawer}
      />
    </div>
  );
}