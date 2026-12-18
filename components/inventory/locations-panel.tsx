"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { createBinAction, createWarehouseAction, updateBinAction, updateWarehouseAction } from "@/app/(dashboard)/catalog/actions";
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
  const [editWarehouse, setEditWarehouse] = useState<WarehouseDTO | null>(null);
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
              {canManage ? (
                <Button type="button" variant="outline" size="sm" className="min-h-11 cursor-pointer" onClick={() => setEditWarehouse(w)}>
                  {t("editWarehouse")}
                </Button>
              ) : null}
              <Button type="button" variant="outline" size="sm" className="min-h-11 cursor-pointer" onClick={() => setOpenBins(w)}>
                {t("manageBins")}
              </Button>
            </div>
          </li>
        ))}
      </ul>

      {editWarehouse ? (
        <WarehouseEditSheet
          warehouse={editWarehouse}
          pending={pending}
          error={error}
          onClose={() => setEditWarehouse(null)}
          onSubmit={(body) => {
            setError(null);
            startTransition(async () => {
              const result = await updateWarehouseAction(body);
              if (!result.ok) {
                setError(message(result));
                return;
              }
              setEditWarehouse(null);
              router.refresh();
            });
          }}
        />
      ) : null}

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
            <li key={b.id} className="space-y-2 px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono tabular-nums">{b.code}</span>
                {!b.isActive ? <StatusBadge tone="warning">{t("binInactive")}</StatusBadge> : null}
              </div>
              {canManage ? (
                <form
                  className="grid gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const fd = new FormData(event.currentTarget);
                    setError(null);
                    startTransition(async () => {
                      const result = await updateBinAction({
                        binId: b.id,
                        name: String(fd.get("name") ?? "") || null,
                        isActive: fd.get("isActive") === "on",
                      });
                      if (!result.ok) {
                        setError(message(result));
                        return;
                      }
                      router.refresh();
                    });
                  }}
                >
                  <fieldset disabled={pending} className="grid gap-2">
                    <Input name="name" aria-label={t("renameBin")} defaultValue={b.name ?? ""} className="min-h-11" />
                    <label className="flex min-h-11 items-center gap-2 text-sm">
                      <input type="checkbox" name="isActive" defaultChecked={b.isActive} className="size-4" />
                      {t("binActive")}
                    </label>
                    <Button type="submit" variant="outline" className="min-h-11">{t("saveBin")}</Button>
                  </fieldset>
                </form>
              ) : null}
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

function WarehouseEditSheet({
  warehouse,
  pending,
  error,
  onClose,
  onSubmit,
}: {
  warehouse: WarehouseDTO;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (body: {
    warehouseId: string;
    name: string;
    isRetailStore: boolean;
    address: { line1: string | null; city: string | null; region: string | null; postalCode: string | null; countryCode: string | null };
  }) => void;
}) {
  const t = useTranslations("catalog");
  const address = warehouse.address;
  const text = (key: string) => (typeof address[key] === "string" ? address[key] : "");
  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-8">
          <SheetTitle>{t("editWarehouse")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">{warehouse.code}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const fd = new FormData(event.currentTarget);
            const value = (key: string) => String(fd.get(key) ?? "").trim() || null;
            onSubmit({
              warehouseId: warehouse.id,
              name: String(fd.get("name") ?? ""),
              isRetailStore: fd.get("isRetailStore") === "on",
              address: {
                line1: value("line1"),
                city: value("city"),
                region: value("region"),
                postalCode: value("postalCode"),
                countryCode: value("countryCode"),
              },
            });
          }}
        >
          <fieldset disabled={pending} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="wh-edit-name">{t("warehouseName")}</Label>
              <Input id="wh-edit-name" name="name" required defaultValue={warehouse.name} className="min-h-11" />
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="isRetailStore" defaultChecked={warehouse.isRetailStore} className="size-4" />
              {t("retailStore")}
            </label>
            <Input name="line1" aria-label={t("addressLine")} defaultValue={text("line1")} className="min-h-11" />
            <Input name="city" aria-label={t("city")} defaultValue={text("city")} className="min-h-11" />
            <Input name="region" aria-label={t("region")} defaultValue={text("region")} className="min-h-11" />
            <Input name="postalCode" aria-label={t("postalCode")} defaultValue={text("postalCode")} className="min-h-11 tabular-nums" />
            <Input name="countryCode" aria-label={t("country")} defaultValue={text("countryCode")} maxLength={2} className="min-h-11 font-mono uppercase" />
            <Button type="submit" className="min-h-11 w-full">{t("saveWarehouse")}</Button>
          </fieldset>
        </form>
      </SheetContent>
    </Sheet>
  );
}