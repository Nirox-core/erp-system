"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";

import { recordReturnAction } from "@/app/(dashboard)/inventory/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { StockLevelDTO } from "@/lib/catalog/dto";
import { channelKey } from "@/lib/i18n-keys";
import { ORDER_CHANNELS } from "@/lib/orders/schemas";

export function ReturnSheet({ target, onClose }: { target: StockLevelDTO; onClose: () => void }) {
  const t = useTranslations("catalog");
  const channels = useTranslations("channels");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const key = useRef(newIdempotencyKey());
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-8">
          <SheetTitle>{t("recordReturn")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">{target.sku}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        <p className="mt-3 text-xs text-muted-foreground">{t("returnBundleManualHint")}</p>
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const fd = new FormData(event.currentTarget);
            setError(null);
            startTransition(async () => {
              const referenceType = String(fd.get("referenceType") ?? "") || null;
              const result = await recordReturnAction({
                warehouseId: target.warehouseId,
                productId: target.productId,
                quantity: String(fd.get("quantity") ?? ""),
                condition: String(fd.get("condition") ?? "resellable") as "resellable" | "damaged",
                referenceType: referenceType as "order" | "rma" | "manual" | null,
                referenceId: String(fd.get("referenceId") ?? "") || null,
                channel: String(fd.get("channel") ?? "") || null,
                reason: String(fd.get("reason") ?? "") || null,
                notes: String(fd.get("notes") ?? "") || null,
                idempotencyKey: key.current,
              });
              if (!result.ok) {
                setError(message(result));
                reportError(result);
                return;
              }
              key.current = newIdempotencyKey();
              router.refresh();
              onClose();
            });
          }}
        >
          <fieldset disabled={pending} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="ret-qty">{t("returnQty")}</Label>
              <Input id="ret-qty" name="quantity" required inputMode="decimal" className="min-h-11 tabular-nums" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-cond">{t("returnCondition")}</Label>
              <NativeSelect id="ret-cond" name="condition" className="min-h-11" defaultValue="resellable">
                <option value="resellable">{t("resellable")}</option>
                <option value="damaged">{t("damaged")}</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-ref-type">{t("returnReference")}</Label>
              <NativeSelect id="ret-ref-type" name="referenceType" className="min-h-11" defaultValue="">
                <option value="">{t("filterAny")}</option>
                <option value="order">{t("returnRefOrder")}</option>
                <option value="rma">{t("returnRefRma")}</option>
                <option value="manual">{t("returnRefManual")}</option>
              </NativeSelect>
            </div>
            <Input name="referenceId" aria-label={t("returnReferenceId")} className="min-h-11 font-mono" />
            <NativeSelect name="channel" aria-label={t("returnChannel")} className="min-h-11" defaultValue="">
              <option value="">{t("filterAny")}</option>
              {ORDER_CHANNELS.map((channel) => (
                <option key={channel} value={channel}>{channels(channelKey(channel))}</option>
              ))}
            </NativeSelect>
            <Input name="reason" aria-label={t("returnReason")} className="min-h-11" />
            <Input name="notes" aria-label={t("notes")} className="min-h-11" />
            <Button type="submit" className="min-h-11 w-full">{t("recordReturn")}</Button>
          </fieldset>
        </form>
      </SheetContent>
    </Sheet>
  );
}
