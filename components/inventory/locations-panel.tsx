"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { createBinAction, createWarehouseAction } from "@/app/(dashboard)/catalog/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { BinDTO, WarehouseDTO } from "@/lib/catalog/dto";

type UsageHint = { used: number; limit: number | null } | null;

export function LocationsPanel({
  warehouses,
  binsByWarehouse,
  canManage,
  usage,
}: {
  warehouses: WarehouseDTO[];
  binsByWarehouse: Record<string, BinDTO[]>;
  canManage: boolean;
  usage: UsageHint;
}) {
  const t = useTranslations("catalog");
  const tSettings = useTranslations("settings");
  const tOnb = useTranslations("onboarding");
  const message = useActionMessage();
  const router = useRouter();
  const [openWarehouse, setOpenWarehouse] = useState(false);
  const [openBins, setOpenBins] = useState<WarehouseDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function onAddWarehouse(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // currentTarget is null once the handler yields (React), so capture the form synchronously.
    const form = e.currentTarget;
    const fd = new FormData(form);
    setError(null);
    startTransition(async () => {
      const res = await createWarehouseAction({
        code: String(fd.get("code") ?? ""),
        name: String(fd.get("name") ?? ""),
        isRetailStore: fd.get("isRetailStore") === "on",
        address: {
          city: String(fd.get("city") ?? "") || null,
          line1: null,
          region: null,
          postalCode: null,
          countryCode: null,
        },
      });
      if (!res.ok) {
        setError(message(res));
        return;
      }
      form.reset();
      setOpenWarehouse(false);
      router.refresh();
    });
  }

  return (
    <section className="space-y-3 rounded-md border border-border p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium">{tSettings("locationsTitle")}</h2>
          <p className="text-sm text-muted-foreground">{t("locationsHint")}</p>
          {usage ? (
            <p className="text-xs text-muted-foreground tabular-nums">
              {usage.limit === null
                ? t("warehouseUsageUnlimited", { used: usage.used })
                : t("warehouseUsage", { used: usage.used, limit: usage.limit })}
            </p>
          ) : null}
        </div>
        {canManage ? (
          <Button type="button" className="min-h-11 cursor-pointer" onClick={() => setOpenWarehouse(true)}>
            {tSettings("addLocation")}
          </Button>
        ) : null}
      </div>

      <ul className="divide-y rounded-md border">
        {warehouses.map((w) => (
          <li key={w.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
            <div>
              <p className="text-sm">{w.name}</p>
              <p className="font-mono text-xs text-muted-foreground tabular-nums">
                {w.code} · {w.binCount} {t("bins")}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <StatusBadge tone="neutral">{w.isRetailStore ? tOnb("store") : tOnb("warehouse")}</StatusBadge>
              <Button type="button" variant="outline" size="sm" className="min-h-11 cursor-pointer" onClick={() => setOpenBins(w)}>
                {t("manageBins")}
              </Button>
            </div>
          </li>
        ))}
      </ul>

      <Sheet open={openWarehouse} onOpenChange={setOpenWarehouse}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          <SheetHeader>
            <SheetTitle>{tSettings("addLocation")}</SheetTitle>
            <SheetDescription>{t("addWarehouseHint")}</SheetDescription>
          </SheetHeader>
          {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
          <form onSubmit={onAddWarehouse} className="mt-4 space-y-3" noValidate>
            <fieldset disabled={pending} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="wh-code">{tSettings("code")}</Label>
                <Input id="wh-code" name="code" required className="min-h-11 font-mono uppercase tabular-nums" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wh-name">{tOnb("locationName")}</Label>
                <Input id="wh-name" name="name" required className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="wh-city">{tOnb("city")}</Label>
                <Input id="wh-city" name="city" className="min-h-11" />
              </div>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <input name="isRetailStore" type="checkbox" className="size-4" />
                {tOnb("store")}
              </label>
            </fieldset>
            <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={pending}>
              {pending ? tSettings("adding") : tSettings("addLocation")}
            </Button>
          </form>
        </SheetContent>
      </Sheet>

      {openBins ? (
        <BinsSheet
          warehouse={openBins}
          bins={binsByWarehouse[openBins.id] ?? []}
          onClose={() => setOpenBins(null)}
          canManage={canManage}
        />
      ) : null}
    </section>
  );
}

function BinsSheet({
  warehouse,
  bins,
  onClose,
  canManage,
}: {
  warehouse: WarehouseDTO;
  bins: BinDTO[];
  onClose: () => void;
  canManage: boolean;
}) {
  const t = useTranslations("catalog");
  const message = useActionMessage();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("manageBins")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">{warehouse.code}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
        <ul className="mt-4 divide-y rounded-md border text-sm">
          {bins.map((b) => (
            <li key={b.id} className="flex items-center justify-between gap-2 px-3 py-2">
              <span className="font-mono tabular-nums">{b.code}</span>
              {!b.isActive ? <StatusBadge tone="warning">{t("binInactive")}</StatusBadge> : null}
            </li>
          ))}
          {bins.length === 0 ? <li className="px-3 py-2 text-muted-foreground">{t("noBins")}</li> : null}
        </ul>
        {canManage ? (
          <form
            className="mt-4 space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const fd = new FormData(form);
              setError(null);
              startTransition(async () => {
                const res = await createBinAction({
                  warehouseId: warehouse.id,
                  code: String(fd.get("code") ?? ""),
                  name: String(fd.get("name") ?? "") || null,
                });
                if (!res.ok) {
                  setError(message(res));
                  return;
                }
                form.reset();
                router.refresh();
              });
            }}
          >
            <Input name="code" placeholder={t("binCode")} required className="min-h-11 font-mono uppercase tabular-nums" />
            <Input name="name" placeholder={t("binName")} className="min-h-11" />
            <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={pending}>
              {t("addBin")}
            </Button>
          </form>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}