"use client";

import { Plus } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { CourierProviderId } from "@/adapters/courier/types";
import type { CourierCatalogEntry, CourierConnectionDto } from "@/lib/logistics/dto";
import { formatDateTime, formatRelative } from "@/lib/format";

import { CourierConnectionStatusBadge } from "./logistics-badges";
import { CourierConnectionDrawer } from "./courier-connection-drawer";

type Warehouse = { id: string; code: string; name: string };

function packOrder(countryCode: string): ("IN" | "GLOBAL")[] {
  return countryCode === "IN" ? ["IN", "GLOBAL"] : ["GLOBAL", "IN"];
}

function catalogInPack(catalog: CourierCatalogEntry[], pack: "IN" | "GLOBAL") {
  return catalog.filter((c) => c.id !== "manual_transport" && c.regions.includes(pack));
}

function profileLabel(t: ReturnType<typeof useTranslations>, profile: CourierConnectionDto["profile"]) {
  return profile === "b2b_surface" ? t("profileB2b") : t("profileB2c");
}

export function CouriersHub({
  connections,
  catalog,
  warehouses,
  countryCode,
  canManage,
  sandboxWorkspace,
  publicOrigin,
  nowMs,
}: {
  connections: CourierConnectionDto[];
  catalog: CourierCatalogEntry[];
  warehouses: Warehouse[];
  countryCode: string;
  canManage: boolean;
  sandboxWorkspace: boolean;
  publicOrigin: string;
  nowMs: number;
}) {
  const t = useTranslations("logistics");
  const locale = useLocale();
  const router = useRouter();
  const searchParams = useSearchParams();
  const openId = searchParams.get("connectionId");
  const createProvider = searchParams.get("provider") as CourierProviderId | null;

  const [drawerCreate, setDrawerCreate] = useState<CourierCatalogEntry | null>(null);
  const byId = useMemo(() => new Map(connections.map((c) => [c.id, c])), [connections]);
  const openConnection = openId ? (byId.get(openId) ?? null) : null;

  const catalogById = useMemo(() => new Map(catalog.map((c) => [c.id, c])), [catalog]);
  const createEntry = canManage
    ? (drawerCreate ?? (createProvider ? (catalogById.get(createProvider) ?? null) : null))
    : null;

  const editCatalog = openConnection ? (catalogById.get(openConnection.provider) ?? null) : null;

  function openDrawer(id: string) {
    const next = new URLSearchParams(searchParams.toString());
    next.set("connectionId", id);
    next.delete("provider");
    router.push(`/logistics/couriers?${next.toString()}`);
  }

  function closeDrawer() {
    setDrawerCreate(null);
    const next = new URLSearchParams(searchParams.toString());
    next.delete("connectionId");
    next.delete("provider");
    router.push(`/logistics/couriers?${next.toString()}`);
  }

  function startCreate(entry: CourierCatalogEntry) {
    setDrawerCreate(entry);
    const next = new URLSearchParams(searchParams.toString());
    next.delete("connectionId");
    next.set("provider", entry.id);
    router.push(`/logistics/couriers?${next.toString()}`);
  }

  const manual = catalogById.get("manual_transport");

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="space-y-1">
          <h1 className="text-base font-semibold">{t("tabCouriers")}</h1>
          <p className="text-sm text-muted-foreground">{t("hubSubtitle")}</p>
        </div>
        {canManage && catalog[0] ? (
          <Button type="button" className="min-h-11" variant="outline" onClick={() => startCreate(catalog[0])}>
            <Plus className="size-4" aria-hidden="true" />
            {t("addConnection")}
          </Button>
        ) : null}
      </div>

      {packOrder(countryCode).map((pack) => (
        <section key={pack} className="space-y-3">
          <h2 className="text-sm font-medium">{pack === "IN" ? t("packIndia") : t("packGlobal")}</h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {catalogInPack(catalog, pack).map((entry) => {
              const linked = connections.filter((c) => c.provider === entry.id);
              return (
                <Card key={entry.id} className="shadow-none">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">{entry.name}</CardTitle>
                    <CardDescription className="text-xs">{entry.regions.join(" · ")}</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {linked.length === 0 ? (
                      <p className="text-sm text-muted-foreground">{t("notConnected")}</p>
                    ) : (
                      <ul className="space-y-2">
                        {linked.map((c) => (
                          <li key={c.id}>
                            <button
                              type="button"
                              className="w-full rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-accent"
                              onClick={() => openDrawer(c.id)}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium">{c.displayName ?? profileLabel(t, c.profile)}</span>
                                <CourierConnectionStatusBadge status={c.status} sandbox={c.sandbox} />
                              </div>
                              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                                {profileLabel(t, c.profile)}
                                {c.accountRef ? ` · ${c.accountRef}` : ""}
                              </p>
                              {c.lastUsedAt ? (
                                <p className="mt-1 text-xs text-muted-foreground">
                                  {formatRelative(c.lastUsedAt, nowMs, locale)}
                                </p>
                              ) : null}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                    {canManage ? (
                      <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => startCreate(entry)}>
                        {linked.length ? t("connect") : t("connect")}
                      </Button>
                    ) : null}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </section>
      ))}

      {manual ? (
        <section className="space-y-3">
          <h2 className="text-sm font-medium">{t("packManual")}</h2>
          <Card className="shadow-none">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">{manual.name}</CardTitle>
              <CardDescription>{t("routeManual")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              {connections.filter((c) => c.provider === "manual_transport").map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="w-full rounded-md border px-3 py-2 text-left text-sm hover:bg-accent"
                  onClick={() => openDrawer(c.id)}
                >
                  <CourierConnectionStatusBadge status={c.status} sandbox={c.sandbox} />
                  <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                    {t("volumetric")}: {c.volumetricDivisor} ({c.volumetricUnit})
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {formatDateTime(c.updatedAt, locale, "UTC")}
                  </p>
                </button>
              ))}
              {canManage ? (
                <Button type="button" className="min-h-11 w-full" variant="outline" onClick={() => startCreate(manual)}>
                  {t("connect")}
                </Button>
              ) : null}
            </CardContent>
          </Card>
        </section>
      ) : null}

      <CourierConnectionDrawer
        open={!!createEntry || !!openConnection}
        mode={createEntry ? "create" : openConnection ? "edit" : "closed"}
        catalogEntry={createEntry ?? editCatalog}
        connection={openConnection}
        warehouses={warehouses}
        canManage={canManage}
        sandboxWorkspace={sandboxWorkspace}
        publicOrigin={publicOrigin}
        onClose={closeDrawer}
      />
    </div>
  );
}