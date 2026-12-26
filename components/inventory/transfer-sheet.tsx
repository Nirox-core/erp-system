"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import {
  cancelTransferAction,
  dispatchTransferAction,
  receiveTransferAction,
} from "@/app/(dashboard)/inventory/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { BatchFields, ProductBatchFields } from "@/components/inventory/batch-fields";
import { useActionCall } from "@/components/settings/use-action-call";
import { useActionMessage } from "@/components/settings/use-action-message";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { toastError } from "@/components/ui/toaster";
import type { StockLevelDTO, TransferDTO, WarehouseDTO } from "@/lib/catalog/dto";
import { newIdempotencyKey } from "@/lib/catalog/idempotency";
import type { ActionFailure } from "@/lib/db/errors";
import { formatUnits } from "@/lib/money/decimal";
import { formatDate, formatNumber } from "@/lib/format";
import { batchRowsPayload, bucketRowsPayload, newBatchRow, plainQuantity, unitsOrNull, type BatchRow } from "@/lib/inventory/batch-rows";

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
  const tBatches = useTranslations("batches");
  const message = useActionMessage();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const locale = useLocale();
  const fieldMessages = useFieldMessages();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
  // One key per opened form: trying again after a lost reply can't move the stock twice.
  const key = useRef(newIdempotencyKey("xfer"));
  const [quantity, setQuantity] = useState("");
  const [damaged, setDamaged] = useState("0");
  const [lost, setLost] = useState("0");
  /** Null = let the server pick (first expiry first); rows = the batches the user named. */
  const [picked, setPicked] = useState<BatchRow[] | null>(null);
  const [arrived, setArrived] = useState<{ transferId: string; rows: BatchRow[] } | null>(null);
  // The sheet stays mounted between uses, so the default mode follows the current target; a manual
  // toggle only lasts until the sheet closes.
  const [pickedMode, setPickedMode] = useState<"dispatch" | "receive" | null>(null);
  const mode = pickedMode ?? (receiveTransfer ? "receive" : "dispatch");
  const setMode = setPickedMode;
  function close() {
    setPickedMode(null);
    setError(null);
    setSuccess(null);
    setFieldErrors({});
    setQuantity("");
    setDamaged("0");
    setLost("0");
    setPicked(null);
    setArrived(null);
    key.current = newIdempotencyKey("xfer");
    onClose();
  }

  /** The buttons sit below a long form and the message above it: say it in a toast as well. */
  const showError = (text: string) => { setError(text); toastError(text); };
  const call = useActionCall(showError);
  function fail(res: ActionFailure) {
    setFieldErrors(res.fieldErrors ?? {});
    showError(message(res));
  }

  // The server can place a parcel by itself unless units of several batches arrived damaged or not at all.
  const parcel = receiveTransfer?.batches ?? [];
  const isSome = (value: string) => value.trim() !== "" && unitsOrNull(value) !== BigInt(0);
  const askArrived = parcel.length > 1 && (isSome(damaged) || isSome(lost));
  const arrivedRows =
    arrived && arrived.transferId === receiveTransfer?.id
      ? arrived.rows
      : parcel.map((b) => ({ ...newBatchRow({ batchId: b.id, quantity: plainQuantity(b.quantity) }), key: b.id }));
  const arrivedTotal = (() => {
    const sent = unitsOrNull(receiveTransfer?.quantity ?? "");
    const missing = unitsOrNull(lost || "0");
    return sent === null || missing === null || missing > sent ? undefined : formatUnits(sent - missing);
  })();

  function onDispatch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!seed) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setFieldErrors({});
    startTransition(async () => {
      const res = await call(() => dispatchTransferAction({
        fromWarehouseId: seed.warehouseId,
        toWarehouseId: String(fd.get("toWarehouseId") ?? ""),
        productId: seed.productId,
        quantity,
        notes: String(fd.get("notes") ?? "") || null,
        batches: seed.trackExpiry && picked ? batchRowsPayload(picked, quantity) : [],
        idempotencyKey: key.current,
      }));
      if (!res) return;
      if (res.ok) {
        setSuccess(t("transferDispatched"));
        router.refresh();
        close();
        return;
      }
      fail(res);
    });
  }

  function onReceive(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!receiveTransfer) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setFieldErrors({});
    startTransition(async () => {
      const res = await call(() => receiveTransferAction({
        transferId: receiveTransfer.id,
        damagedQuantity: damaged || "0",
        lostQuantity: lost || "0",
        notes: String(fd.get("notes") ?? "") || null,
        batches: askArrived ? bucketRowsPayload(arrivedRows) : [],
        idempotencyKey: key.current,
      }));
      if (!res) return;
      if (res.ok) {
        setSuccess(t("transferReceived"));
        router.refresh();
        close();
        return;
      }
      fail(res);
    });
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !next && close()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-14">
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
            <fieldset disabled={pending} className="min-w-0 space-y-3">
              <p className="text-sm text-muted-foreground">
                {t("fromWarehouse")} <span className="font-mono tabular-nums">{seed.warehouseCode}</span>
              </p>
              <div className="space-y-1.5">
                <Label htmlFor="xfer-to">{t("toWarehouse")}</Label>
                <NativeSelect id="xfer-to" name="toWarehouseId" required className="min-h-11" aria-describedby={fieldErrors.toWarehouseId ? "xfer-to-error" : undefined}>
                  <option value="">{t("pickWarehouse")}</option>
                  {warehouses
                    .filter((w) => w.id !== seed.warehouseId)
                    .map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code} — {w.name}
                      </option>
                    ))}
                </NativeSelect>
                <FieldError id="xfer-to-error" messages={fieldMessages(fieldErrors.toWarehouseId)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="xfer-qty">{t("qty")}</Label>
                <Input id="xfer-qty" name="quantity" required value={quantity} onChange={(e) => setQuantity(e.target.value)} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" aria-describedby={fieldErrors.quantity ? "xfer-qty-error" : undefined} />
                <FieldError id="xfer-qty-error" messages={fieldMessages(fieldErrors.quantity)} />
              </div>
              {seed.trackExpiry ? (
                <div className="space-y-2">
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                    <input type="checkbox" className="size-4" checked={picked !== null} onChange={(e) => setPicked(e.target.checked ? [newBatchRow()] : null)} />
                    {tBatches("pickMyself")}
                  </label>
                  {picked ? (
                    <ProductBatchFields id="xfer-batch" productId={seed.productId} warehouseId={seed.warehouseId} rows={picked} onChange={setPicked} target={quantity} errors={fieldErrors.batches} />
                  ) : (
                    <p className="text-xs text-muted-foreground">{tBatches("fefoAuto")}</p>
                  )}
                </div>
              ) : null}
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
            <fieldset disabled={pending} className="min-w-0 space-y-3">
            <p className="text-sm tabular-nums">
              {receiveTransfer.fromWarehouseCode} → {receiveTransfer.toWarehouseCode} · {formatNumber(receiveTransfer.quantity, locale)}
            </p>
            <TransferBatches batches={parcel} />
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1.5">
                <Label htmlFor="rcv-dmg">{t("damagedOnArrival")}</Label>
                <Input id="rcv-dmg" value={damaged} onChange={(e) => setDamaged(e.target.value)} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" aria-describedby={fieldErrors.damagedQuantity ? "rcv-dmg-error" : undefined} />
                <FieldError id="rcv-dmg-error" messages={fieldMessages(fieldErrors.damagedQuantity)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="rcv-lost">{t("lostOnArrival")}</Label>
                <Input id="rcv-lost" value={lost} onChange={(e) => setLost(e.target.value)} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" aria-describedby={fieldErrors.lostQuantity ? "rcv-lost-error" : undefined} />
                <FieldError id="rcv-lost-error" messages={fieldMessages(fieldErrors.lostQuantity)} />
              </div>
            </div>
            {askArrived ? (
              <BatchFields
                id="rcv-batch"
                rows={arrivedRows}
                onChange={(rows) => setArrived({ transferId: receiveTransfer.id, rows })}
                options={parcel}
                today={null}
                buckets
                target={arrivedTotal}
                hint={tBatches("arrivedHint")}
                errors={fieldErrors.batches}
              />
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="rcv-notes">{t(isSome(lost) ? "notesLostRequired" : "notes")}</Label>
              <Textarea id="rcv-notes" name="notes" rows={2} aria-describedby={fieldErrors.notes ? "rcv-notes-error" : undefined} />
              <FieldError id="rcv-notes-error" messages={fieldMessages(fieldErrors.notes)} />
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
                    const res = await call(() => cancelTransferAction({
                      transferId: receiveTransfer.id,
                      reason,
                      idempotencyKey: newIdempotencyKey("xcan"),
                    }));
                    if (!res) return;
                    if (!res.ok) showError(message(res));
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
            </fieldset>
          </form>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** The batches inside a parcel, one line each. */
export function TransferBatches({ batches }: { batches: TransferDTO["batches"] }) {
  const t = useTranslations("batches");
  const locale = useLocale();
  if (batches.length === 0) return null;
  return (
    <ul aria-label={t("title")} className="space-y-0.5 text-xs tabular-nums text-muted-foreground">
      {batches.map((b) => (
        <li key={b.id}>
          {t("option", { number: b.batchNumber, date: formatDate(b.expiryDate, locale, "UTC") })} · {formatNumber(b.quantity, locale)}
        </li>
      ))}
    </ul>
  );
}