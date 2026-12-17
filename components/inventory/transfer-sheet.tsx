"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import {
  cancelTransferAction,
  dispatchTransferAction,
  receiveTransferAction,
} from "@/app/(dashboard)/inventory/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { StockLevelDTO, TransferDTO, WarehouseDTO } from "@/lib/catalog/dto";
import { newIdempotencyKey } from "@/lib/catalog/idempotency";

export function TransferSheet({
  open,
  seed,
  warehouses,
  receiveTransfer,
  onClose,
}: {
  open: boolean;
  seed: StockLevelDTO | null;
  warehouses: WarehouseDTO[];
  receiveTransfer?: TransferDTO | null;
  onClose: () => void;
}) {
  const t = useTranslations("catalog");
  const message = useActionMessage();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  // The sheet stays mounted between uses, so the default mode follows the current target; a manual
  // toggle only lasts until the sheet closes.
  const [pickedMode, setPickedMode] = useState<"dispatch" | "receive" | null>(null);
  const mode = pickedMode ?? (receiveTransfer ? "receive" : "dispatch");
  const setMode = setPickedMode;
  function close() {
    setPickedMode(null);
    setError(null);
    setSuccess(null);
    onClose();
  }

  function onDispatch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!seed) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    startTransition(async () => {
      const res = await dispatchTransferAction({
        fromWarehouseId: seed.warehouseId,
        toWarehouseId: String(fd.get("toWarehouseId") ?? ""),
        productId: seed.productId,
        quantity: String(fd.get("quantity") ?? ""),
        notes: String(fd.get("notes") ?? "") || null,
        idempotencyKey: newIdempotencyKey("xfer"),
      });
      if (res.ok) {
        setSuccess(t("transferDispatched"));
        router.refresh();
        close();
        return;
      }
      setError(message(res));
    });
  }

  function onReceive(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!receiveTransfer) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    startTransition(async () => {
      const res = await receiveTransferAction({
        transferId: receiveTransfer.id,
        damagedQuantity: String(fd.get("damagedQuantity") ?? "0"),
        notes: String(fd.get("notes") ?? "") || null,
        idempotencyKey: newIdempotencyKey("rcv"),
      });
      if (res.ok) {
        setSuccess(t("transferReceived"));
        router.refresh();
        close();
        return;
      }
      setError(message(res));
    });
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !next && close()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{mode === "receive" ? t("receiveTransfer") : t("transferStock")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">
            {seed?.sku ?? receiveTransfer?.sku}
          </SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
        {success ? <Alert variant="success" className="mt-4">{success}</Alert> : null}

        {seed && receiveTransfer ? (
        <div className="mt-3 flex gap-2">
          <Button
            type="button"
            size="sm"
            variant={mode === "dispatch" ? "default" : "outline"}
            className="min-h-11 cursor-pointer"
            onClick={() => setMode("dispatch")}
          >
            {t("dispatch")}
          </Button>
          {receiveTransfer ? (
            <Button
              type="button"
              size="sm"
              variant={mode === "receive" ? "default" : "outline"}
              className="min-h-11 cursor-pointer"
              onClick={() => setMode("receive")}
            >
              {t("receiveTransfer")}
            </Button>
          ) : null}
        </div>
        ) : null}

        {mode === "dispatch" && seed ? (
          <form onSubmit={onDispatch} className="mt-4 space-y-3" noValidate>
            <fieldset disabled={pending} className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {t("fromWarehouse")} <span className="font-mono tabular-nums">{seed.warehouseCode}</span>
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="xfer-to">{t("toWarehouse")}</Label>
                <NativeSelect id="xfer-to" name="toWarehouseId" required className="min-h-11">
                  <option value="">{t("pickWarehouse")}</option>
                  {warehouses
                    .filter((w) => w.id !== seed.warehouseId)
                    .map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code} — {w.name}
                      </option>
                    ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="xfer-qty">{t("qty")}</Label>
                <Input id="xfer-qty" name="quantity" required inputMode="decimal" className="min-h-11 tabular-nums" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="xfer-notes">{t("notes")}</Label>
                <Textarea id="xfer-notes" name="notes" rows={2} />
              </div>
            </fieldset>
            <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={pending}>
              {t("dispatchTransfer")}
            </Button>
          </form>
        ) : null}

        {mode === "receive" && receiveTransfer ? (
          <form onSubmit={onReceive} className="mt-4 space-y-3" noValidate>
            <p className="text-sm tabular-nums">
              {receiveTransfer.fromWarehouseCode} → {receiveTransfer.toWarehouseCode} · {receiveTransfer.quantity}
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="rcv-dmg">{t("damagedOnArrival")}</Label>
              <Input id="rcv-dmg" name="damagedQuantity" defaultValue="0" inputMode="decimal" className="min-h-11 tabular-nums" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rcv-notes">{t("notes")}</Label>
              <Textarea id="rcv-notes" name="notes" rows={2} />
            </div>
            <div className="flex flex-col gap-2">
              <Button type="submit" className="min-h-11 cursor-pointer" disabled={pending}>
                {t("confirmReceive")}
              </Button>
              <Button
                type="button"
                variant="destructive"
                className="min-h-11 cursor-pointer"
                disabled={pending}
                onClick={() => {
                  const reason = window.prompt(t("cancelReasonPrompt"));
                  if (!reason) return;
                  startTransition(async () => {
                    const res = await cancelTransferAction({
                      transferId: receiveTransfer.id,
                      reason,
                      idempotencyKey: newIdempotencyKey("xcan"),
                    });
                    if (!res.ok) setError(message(res));
                    else {
                      router.refresh();
                      close();
                    }
                  });
                }}
              >
                {t("cancelTransfer")}
              </Button>
            </div>
          </form>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}