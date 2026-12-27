"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { ErrorForm, useFormErrors, type FormErrors } from "@/components/forms/use-form-errors";
import { binCreateSchema, binUpdateSchema, warehouseCreateSchema, warehouseUpdateSchema } from "@/lib/catalog/schemas";
import { createBinAction, createWarehouseAction, updateBinAction, updateWarehouseAction } from "@/app/(dashboard)/catalog/actions";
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
  const router = useRouter();
  const [openWarehouse, setOpenWarehouse] = useState(false);
  const [editWarehouse, setEditWarehouse] = useState<WarehouseDTO | null>(null);
  const [openBins, setOpenBins] = useState<WarehouseDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "location-create" });
  const [pending, startTransition] = useTransition();

  function onAddWarehouse(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // currentTarget is null once the handler yields (React), so capture the form synchronously.
    const form = e.currentTarget;
    const fd = new FormData(form);
    setError(null);
    const input = {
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
    };
    if (!fields.validate(warehouseCreateSchema, input)) return;
    startTransition(async () => {
      const res = await createWarehouseAction(input);
      if (!res.ok) {
        setError(fields.fail(res));
        return;
      }
      form.reset();
      fields.saved();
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
          onSubmit={(body, form) => {
            setError(null);
            if (!form.validate(warehouseUpdateSchema, body)) return;
            startTransition(async () => {
              const result = await updateWarehouseAction(body);
              if (!result.ok) {
                setError(form.fail(result));
                return;
              }
              form.saved();
              setEditWarehouse(null);
              router.refresh();
            });
          }}
        />
      ) : null}

      <Sheet open={openWarehouse} onOpenChange={(next) => {
        fields.clear();
        setOpenWarehouse(next);
      }}>
        <SheetContent className="w-full overflow-y-auto sm:max-w-md">
          <SheetHeader>
            <SheetTitle>{tSettings("addLocation")}</SheetTitle>
            <SheetDescription>{t("addWarehouseHint")}</SheetDescription>
          </SheetHeader>
          {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
          <ErrorForm form={fields} onSubmit={onAddWarehouse} className="mt-4 space-y-3" noValidate>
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
                <Input id="wh-city" data-field="address.city" name="city" className="min-h-11" />
              </div>
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <input name="isRetailStore" type="checkbox" className="size-4" />
                {tOnb("store")}
              </label>
            </fieldset>
            <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={pending}>
              {pending ? tSettings("adding") : tSettings("addLocation")}
            </Button>
          </ErrorForm>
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

function BinEditForm({ bin, onError }: { bin: BinDTO; onError: (message: string | null) => void }) {
  const t = useTranslations("catalog");
  const router = useRouter();
  const fields = useFormErrors({ groupKey: `bin-${bin.id}` });
  const [pending, startTransition] = useTransition();
  return (
    <ErrorForm form={fields}
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const fd = new FormData(event.currentTarget);
        onError(null);
        const input = {
          binId: bin.id,
          name: String(fd.get("name") ?? "") || null,
          isActive: fd.get("isActive") === "on",
        };
        if (!fields.validate(binUpdateSchema, input)) return;
        startTransition(async () => {
          const result = await updateBinAction(input);
          if (!result.ok) {
            onError(fields.fail(result));
            return;
          }
          fields.saved();
          router.refresh();
        });
      }}
    >
      <fieldset disabled={pending} className="grid gap-2">
        <div className="space-y-1.5">
          <Label htmlFor={`bin-name-${bin.id}`}>{t("renameBin")}</Label>
          <Input id={`bin-name-${bin.id}`} name="name" defaultValue={bin.name ?? ""} className="min-h-11" />
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" name="isActive" defaultChecked={bin.isActive} className="size-4" />
          {t("binActive")}
        </label>
        <Button type="submit" variant="outline" className="min-h-11">{t("saveBin")}</Button>
      </fieldset>
    </ErrorForm>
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
  const fields = useFormErrors({ groupKey: "bin-create" });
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
                <BinEditForm bin={b} onError={setError} />
              ) : null}
            </li>
          ))}
          {bins.length === 0 ? <li className="px-3 py-2 text-muted-foreground">{t("noBins")}</li> : null}
        </ul>
        {canManage ? (
          <ErrorForm form={fields}
            className="mt-4 space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const fd = new FormData(form);
              setError(null);
              const input = {
                warehouseId: warehouse.id,
                code: String(fd.get("code") ?? ""),
                name: String(fd.get("name") ?? "") || null,
              };
              if (!fields.validate(binCreateSchema, input)) return;
              startTransition(async () => {
                const res = await createBinAction(input);
                if (!res.ok) {
                  setError(fields.fail(res));
                  return;
                }
                form.reset();
                fields.saved();
                router.refresh();
              });
            }}
          >
            <Input name="code" aria-label={t("binCode")} placeholder={t("binCode")} required className="min-h-11 font-mono uppercase tabular-nums" />
            <Input name="name" aria-label={t("binName")} placeholder={t("binName")} className="min-h-11" />
            <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={pending}>
              {t("addBin")}
            </Button>
          </ErrorForm>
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
  }, form: FormErrors) => void;
}) {
  const t = useTranslations("catalog");
  const fields = useFormErrors({ groupKey: "location-edit" });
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
        <ErrorForm form={fields}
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
            }, fields);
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
            <div className="space-y-1.5">
              <Label htmlFor="wh-edit-line1">{t("addressLine")}</Label>
              <Input id="wh-edit-line1" name="line1" data-field="address.line1" defaultValue={text("line1")} className="min-h-11" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wh-edit-city">{t("city")}</Label>
              <Input id="wh-edit-city" name="city" data-field="address.city" defaultValue={text("city")} className="min-h-11" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wh-edit-region">{t("region")}</Label>
              <Input id="wh-edit-region" name="region" data-field="address.region" defaultValue={text("region")} className="min-h-11" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wh-edit-postalCode">{t("postalCode")}</Label>
              <Input id="wh-edit-postalCode" name="postalCode" data-field="address.postalCode" defaultValue={text("postalCode")} className="min-h-11 tabular-nums" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wh-edit-countryCode">{t("country")}</Label>
              <Input id="wh-edit-countryCode" name="countryCode" data-field="address.countryCode" defaultValue={text("countryCode")} maxLength={2} className="min-h-11 font-mono uppercase" />
            </div>
            <Button type="submit" className="min-h-11 w-full">{t("saveWarehouse")}</Button>
          </fieldset>
        </ErrorForm>
      </SheetContent>
    </Sheet>
  );
}