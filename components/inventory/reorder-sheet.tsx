"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { stockReorderSchema } from "@/lib/catalog/schemas";
import { setReorderSettingsAction } from "@/app/(dashboard)/inventory/actions";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import type { BinDTO, StockLevelDTO } from "@/lib/catalog/dto";

export function ReorderSheet({
  target,
  bins,
  onClose,
}: {
  target: StockLevelDTO;
  bins: BinDTO[];
  onClose: () => void;
}) {
  const t = useTranslations("catalog");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "reorder" });
  const active = bins.filter((bin) => bin.isActive || bin.id === target.binId);

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-8">
          <SheetTitle>{t("reorderSettings")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">{target.sku} · {target.warehouseCode}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        <ErrorForm form={fields}
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const fd = new FormData(event.currentTarget);
            setError(null);
            const input = {
              warehouseId: target.warehouseId,
              productId: target.productId,
              reorderPoint: String(fd.get("reorderPoint") ?? "") || null,
              reorderQty: String(fd.get("reorderQty") ?? "") || null,
              binId: String(fd.get("binId") ?? "") || null,
            };
            if (!fields.validate(stockReorderSchema, input)) return;
            startTransition(async () => {
              const result = await setReorderSettingsAction(input);
              if (!result.ok) {
                setError(fields.report(result));
                return;
              }
              fields.saved();
              router.refresh();
              onClose();
            });
          }}
        >
          <fieldset disabled={pending} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="re-point">{t("reorderPoint")}</Label>
              <Input id="re-point" name="reorderPoint" defaultValue={target.reorderPointOverride ?? ""} inputMode="decimal" className="min-h-11 tabular-nums" placeholder={target.reorderPoint} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="re-qty">{t("reorderQty")}</Label>
              <Input id="re-qty" name="reorderQty" defaultValue={target.reorderQty ?? ""} inputMode="decimal" className="min-h-11 tabular-nums" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="re-bin">{t("manageBins")}</Label>
              <NativeSelect id="re-bin" name="binId" className="min-h-11" defaultValue={target.binId ?? ""}>
                <option value="">{t("clearBin")}</option>
                {active.map((bin) => (
                  <option key={bin.id} value={bin.id}>{bin.code}</option>
                ))}
              </NativeSelect>
            </div>
            <Button type="submit" className="min-h-11 w-full">{t("saveWarehouse")}</Button>
          </fieldset>
        </ErrorForm>
      </SheetContent>
    </Sheet>
  );
}
