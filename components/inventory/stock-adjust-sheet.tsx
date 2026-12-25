"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { adjustStockAction } from "@/app/(dashboard)/inventory/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { StockLevelDTO } from "@/lib/catalog/dto";
import { newIdempotencyKey } from "@/lib/catalog/idempotency";

export type AdjustPreset = {
  warehouseId: string;
  productId: string;
  sku: string;
  bucket: "available" | "damaged";
  quantityDelta: string;
  reason: string;
  notes?: string;
  movementType?: "opening" | "receipt" | "adjustment";
};

export function StockAdjustSheet({
  open,
  row,
  preset,
  warehouses,
  onAdjusted,
  onClose,
}: {
  open: boolean;
  row: StockLevelDTO | null;
  preset?: AdjustPreset | null;
  /** With a preset: let the user pick the location (starts at the preset's). */
  warehouses?: { id: string; code: string; name: string }[];
  onAdjusted?: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("catalog");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [pending, startTransition] = useTransition();

  /** The sheet stays mounted, so clear stale alerts whenever it closes. */
  function close() {
    setError(null);
    setSuccess(null);
    setFieldErrors({});
    onClose();
  }

  const target = row
    ? {
        warehouseId: row.warehouseId,
        productId: row.productId,
        sku: row.sku,
        warehouseCode: row.warehouseCode,
      }
    : preset
      ? {
          warehouseId: preset.warehouseId,
          productId: preset.productId,
          sku: preset.sku,
          warehouseCode: "",
        }
      : null;

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!target) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setSuccess(null);
    setFieldErrors({});
    startTransition(async () => {
      const res = await adjustStockAction({
        warehouseId: String(fd.get("warehouseId") ?? "") || target.warehouseId,
        productId: target.productId,
        bucket: (String(fd.get("bucket") ?? "available") as "available" | "damaged"),
        movementType: String(fd.get("movementType") ?? "adjustment") as "opening" | "receipt" | "adjustment",
        quantityDelta: String(fd.get("quantityDelta") ?? ""),
        reason: String(fd.get("reason") ?? "") || null,
        notes: String(fd.get("notes") ?? "") || null,
        idempotencyKey: newIdempotencyKey("adj"),
      });
      if (res.ok) {
        setSuccess(res.data.replayed ? t("idempotentReplay") : t("stockUpdated"));
        router.refresh();
        onAdjusted?.();
        if (!res.data.replayed) close();
        return;
      }
      if (res.fieldErrors) {
        const next: Record<string, string[]> = {};
        for (const [key, val] of Object.entries(res.fieldErrors)) {
          if (val?.length) next[key] = val;
        }
        setFieldErrors(next);
      }
      setError(message(res));
    });
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !next && close()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{t("adjustStock")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">
            {target ? `${target.sku}${target.warehouseCode ? ` · ${target.warehouseCode}` : ""}` : ""}
          </SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
        {success ? <Alert variant="success" className="mt-4">{success}</Alert> : null}
        {target ? (
          <form onSubmit={onSubmit} className="mt-4 space-y-3" noValidate>
            <fieldset disabled={pending} className="space-y-3">
              {warehouses && !row ? (
                <div className="space-y-1.5">
                  <Label htmlFor="adj-warehouse">{t("adjustLocation")}</Label>
                  <NativeSelect id="adj-warehouse" name="warehouseId" defaultValue={target.warehouseId} className="min-h-11">
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="adj-type">{t("movementType")}</Label>
                <NativeSelect id="adj-type" name="movementType" defaultValue={preset?.movementType ?? "adjustment"} className="min-h-11">
                  <option value="adjustment">{t("movAdjustment")}</option>
                  <option value="receipt">{t("movReceipt")}</option>
                  <option value="opening">{t("movOpening")}</option>
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adj-bucket">{t("bucket")}</Label>
                <NativeSelect
                  id="adj-bucket"
                  name="bucket"
                  defaultValue={preset?.bucket ?? "available"}
                  className="min-h-11"
                >
                  <option value="available">{t("bucketAvailable")}</option>
                  <option value="damaged">{t("bucketDamaged")}</option>
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adj-delta">{t("quantityDelta")}</Label>
                <Input
                  id="adj-delta"
                  name="quantityDelta"
                  required
                  defaultValue={preset?.quantityDelta ?? ""}
                  inputMode="decimal"
                  className="min-h-11 tabular-nums"
                  aria-describedby={fieldErrors.quantityDelta ? "adj-delta-error" : undefined}
                />
                <FieldError id="adj-delta-error" messages={fieldErrors.quantityDelta} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adj-reason">{t("reason")}</Label>
                <Input
                  id="adj-reason"
                  name="reason"
                  defaultValue={preset?.reason ?? ""}
                  className="min-h-11"
                  aria-describedby={fieldErrors.reason ? "adj-reason-error" : undefined}
                />
                <FieldError id="adj-reason-error" messages={fieldErrors.reason} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adj-notes">{t("notes")}</Label>
                <Textarea id="adj-notes" name="notes" rows={2} defaultValue={preset?.notes ?? ""} />
              </div>
            </fieldset>
            <div className="flex gap-2">
              <Button type="button" variant="outline" className="min-h-11 flex-1 cursor-pointer" onClick={close}>
                {tCommon("cancel")}
              </Button>
              <Button type="submit" className="min-h-11 flex-1 cursor-pointer" disabled={pending}>
                {pending ? tCommon("saving") : t("applyAdjustment")}
              </Button>
            </div>
          </form>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}