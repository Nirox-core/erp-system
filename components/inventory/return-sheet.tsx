"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { stockReturnSchema } from "@/lib/catalog/schemas";
import { recordReturnAction } from "@/app/(dashboard)/inventory/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { ProductBatchFields } from "@/components/inventory/batch-fields";
import { useActionCall } from "@/components/settings/use-action-call";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { toastError } from "@/components/ui/toaster";
import type { StockLevelDTO } from "@/lib/catalog/dto";
import { channelKey } from "@/lib/i18n-keys";
import { batchRowsPayload, newBatchRow } from "@/lib/inventory/batch-rows";
import { ORDER_CHANNELS } from "@/lib/orders/schemas";

export function ReturnSheet({ target, onClose }: { target: StockLevelDTO; onClose: () => void }) {
  const t = useTranslations("catalog");
  const channels = useTranslations("channels");
  const tBatches = useTranslations("batches");
  const router = useRouter();
  const key = useRef(newIdempotencyKey());
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "stock-return", labels: { batches: tBatches("fieldsTitle") } });
  const call = useActionCall((lost) => { setError(lost); toastError(lost); });
  const [quantity, setQuantity] = useState("");
  const [condition, setCondition] = useState<"resellable" | "damaged">("resellable");
  const [referenceType, setReferenceType] = useState("");
  const [rows, setRows] = useState(() => [newBatchRow()]);
  // Damaged units of an order go back to the batches that shipped on it when no batch is named.
  const blank = rows.every((r) => !r.batchId && !r.batchNumber.trim() && !r.expiryDate);
  const optionalBatches = condition === "damaged" && referenceType === "order";

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("recordReturn")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">{target.sku}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        <p className="mt-3 text-xs text-muted-foreground">{t("returnBundleManualHint")}</p>
        <ErrorForm form={fields}
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const fd = new FormData(event.currentTarget);
            setError(null);
            const input = {
              warehouseId: target.warehouseId,
              productId: target.productId,
              quantity,
              condition,
              referenceType: (referenceType || null) as "order" | "rma" | "manual" | null,
              referenceId: String(fd.get("referenceId") ?? "") || null,
              channel: String(fd.get("channel") ?? "") || null,
              reason: String(fd.get("reason") ?? "") || null,
              notes: String(fd.get("notes") ?? "") || null,
              batches: target.trackExpiry && !(optionalBatches && blank) ? batchRowsPayload(rows, quantity) : [],
              idempotencyKey: key.current,
            };
            if (!fields.validate(stockReturnSchema, input)) return;
            startTransition(async () => {
              const result = await call(() => recordReturnAction(input));
              if (!result) return;
              if (!result.ok) {
                setError(fields.report(result));
                return;
              }
              key.current = newIdempotencyKey();
              fields.saved();
              router.refresh();
              onClose();
            });
          }}
        >
          <fieldset disabled={pending} className="min-w-0 space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="ret-qty">{t("returnQty")}</Label>
              <Input id="ret-qty" name="quantity" required value={quantity} onChange={(e) => setQuantity(e.target.value)} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-cond">{t("returnCondition")}</Label>
              <NativeSelect id="ret-cond" name="condition" className="min-h-11" value={condition} onChange={(e) => setCondition(e.target.value as "resellable" | "damaged")}>
                <option value="resellable">{t("resellable")}</option>
                <option value="damaged">{t("damaged")}</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-ref-type">{t("returnReference")}</Label>
              <NativeSelect id="ret-ref-type" name="referenceType" className="min-h-11" value={referenceType} onChange={(e) => setReferenceType(e.target.value)}>
                <option value="">{t("filterAny")}</option>
                <option value="order">{t("returnRefOrder")}</option>
                <option value="rma">{t("returnRefRma")}</option>
                <option value="manual">{t("returnRefManual")}</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-ref-id">{t("returnReferenceId")}</Label>
              <Input id="ret-ref-id" name="referenceId" className="min-h-11 font-mono" />
            </div>
            <div className="space-y-1.5">
            <Label htmlFor="ret-channel">{t("returnChannel")}</Label>
            <NativeSelect id="ret-channel" name="channel" className="min-h-11" defaultValue="">
              <option value="">{t("filterAny")}</option>
              {ORDER_CHANNELS.map((channel) => (
                <option key={channel} value={channel}>{channels(channelKey(channel))}</option>
              ))}
            </NativeSelect>
            </div>
            {target.trackExpiry && quantity.trim() !== "" ? (
              <ProductBatchFields
                id="ret-batch"
                productId={target.productId}
                warehouseId={target.warehouseId}
                rows={rows}
                onChange={setRows}
                target={quantity}
                allowNew
                warnExpired
                hint={referenceType === "order" ? tBatches(optionalBatches ? "returnOrderOptionalHint" : "returnOrderHint") : undefined}
                errors={fields.errors.batches}
              />
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="ret-reason">{t("returnReason")}</Label>
              <Input id="ret-reason" name="reason" className="min-h-11" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-notes">{t("notes")}</Label>
              <Input id="ret-notes" name="notes" className="min-h-11" />
            </div>
            <Button type="submit" className="min-h-11 w-full">{t("recordReturn")}</Button>
          </fieldset>
        </ErrorForm>
      </SheetContent>
    </Sheet>
  );
}
