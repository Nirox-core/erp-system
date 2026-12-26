"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { adjustStockAction, moveStockBucketAction } from "@/app/(dashboard)/inventory/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { ProductBatchFields } from "@/components/inventory/batch-fields";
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
import { toastError, toastSuccess } from "@/components/ui/toaster";
import type { StockLevelDTO } from "@/lib/catalog/dto";
import { newIdempotencyKey } from "@/lib/catalog/idempotency";
import { batchRowsPayload, newBatchRow, type BatchBucket, type BatchRow } from "@/lib/inventory/batch-rows";

export type AdjustPreset = {
  warehouseId: string;
  productId: string;
  sku: string;
  bucket: "available" | "damaged";
  quantityDelta: string;
  reason: string;
  notes?: string;
  movementType?: "opening" | "receipt" | "adjustment";
  /** The product tracks expiry dates, so every movement names its batches. */
  trackExpiry: boolean;
  batchId?: string | null;
};
type Mode = "adjust" | "move";
type Draft = { warehouseId: string; movementType: string; bucket: BatchBucket; quantity: string; rows: BatchRow[] };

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
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [pending, startTransition] = useTransition();
  const fieldMessages = useFieldMessages();
  const [mode, setMode] = useState<Mode>("adjust");
  // Null until the first edit: the sheet stays mounted, so its defaults follow the current row or preset.
  const [edited, setEdited] = useState<Draft | null>(null);
  // One key per opened form: trying again after a lost reply can't book the movement twice.
  const key = useRef(newIdempotencyKey("adj"));

  /** The buttons sit below a long form and the message above it: say it in a toast as well. */
  const showError = (text: string) => { setError(text); toastError(text); };
  const call = useActionCall(showError);

  function reset() {
    setError(null);
    setFieldErrors({});
    setEdited(null);
    key.current = newIdempotencyKey("adj");
  }

  /** The sheet stays mounted, so clear everything whenever it closes. */
  function close() {
    reset();
    setMode("adjust");
    onClose();
  }

  const target = row
    ? {
        warehouseId: row.warehouseId,
        productId: row.productId,
        sku: row.sku,
        warehouseCode: row.warehouseCode,
        trackExpiry: row.trackExpiry,
      }
    : preset
      ? {
          warehouseId: preset.warehouseId,
          productId: preset.productId,
          sku: preset.sku,
          warehouseCode: "",
          trackExpiry: preset.trackExpiry,
        }
      : null;
  const [firstRow] = useState(() => newBatchRow());
  const draft: Draft = edited ?? {
    warehouseId: target?.warehouseId ?? "",
    movementType: preset?.movementType ?? "adjustment",
    bucket: preset?.bucket ?? "available",
    quantity: preset?.quantityDelta ?? "",
    rows: [{ ...firstRow, batchId: preset?.batchId ?? "" }],
  };
  const patch = (next: Partial<Draft>) => setEdited({ ...draft, ...next });
  const incoming = mode === "adjust" && draft.quantity.trim() !== "" && !draft.quantity.trim().startsWith("-");

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!target) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setFieldErrors({});
    startTransition(async () => {
      const shared = {
        warehouseId: draft.warehouseId || target.warehouseId,
        productId: target.productId,
        notes: String(fd.get("notes") ?? "") || null,
        batches: target.trackExpiry ? batchRowsPayload(draft.rows, draft.quantity) : [],
        idempotencyKey: key.current,
      };
      const reason = String(fd.get("reason") ?? "");
      const res =
        mode === "move"
          ? await call(() => moveStockBucketAction({
              ...shared,
              fromBucket: draft.bucket,
              toBucket: draft.bucket === "available" ? "damaged" : "available",
              quantity: draft.quantity,
              reason,
            }))
          : await call(() => adjustStockAction({
              ...shared,
              bucket: draft.bucket,
              movementType: draft.movementType as "opening" | "receipt" | "adjustment",
              quantityDelta: draft.quantity,
              reason: reason || null,
            }));
      if (!res) return;
      if (res.ok) {
        toastSuccess(res.data.replayed ? t("idempotentReplay") : t("stockUpdated"));
        router.refresh();
        onAdjusted?.();
        close();
        return;
      }
      if (res.fieldErrors) {
        const next: Record<string, string[]> = {};
        for (const [key, val] of Object.entries(res.fieldErrors)) {
          if (val?.length) next[key] = val;
        }
        setFieldErrors(next);
      }
      showError(message(res));
    });
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !next && close()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("adjustStock")}</SheetTitle>
          <SheetDescription className="font-mono tabular-nums">
            {target ? `${target.sku}${target.warehouseCode ? ` · ${target.warehouseCode}` : ""}` : ""}
          </SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-4">{error}</Alert> : null}
        {target ? (
          <div role="group" aria-label={t("adjustMode")} className="mt-4 grid grid-cols-2 gap-2">
            {(["adjust", "move"] as const).map((m) => (
              <Button
                key={m}
                type="button"
                size="sm"
                aria-pressed={mode === m}
                variant={mode === m ? "default" : "outline"}
                className="h-auto min-h-11 cursor-pointer whitespace-normal"
                disabled={pending}
                onClick={() => {
                  reset();
                  setMode(m);
                }}
              >
                {t(m === "adjust" ? "adjustModeAdjust" : "adjustModeMove")}
              </Button>
            ))}
          </div>
        ) : null}
        {target ? (
          <form key={mode} onSubmit={onSubmit} className="mt-4 space-y-3" noValidate>
            <fieldset disabled={pending} className="min-w-0 space-y-3">
              {warehouses && !row ? (
                <div className="space-y-1.5">
                  <Label htmlFor="adj-warehouse">{t("adjustLocation")}</Label>
                  <NativeSelect id="adj-warehouse" value={draft.warehouseId} onChange={(e) => patch({ warehouseId: e.target.value, rows: [newBatchRow()] })} className="min-h-11">
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>{w.code} — {w.name}</option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
              {mode === "adjust" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="adj-type">{t("movementType")}</Label>
                  <NativeSelect id="adj-type" value={draft.movementType} onChange={(e) => patch({ movementType: e.target.value })} className="min-h-11">
                    <option value="adjustment">{t("movAdjustment")}</option>
                    <option value="receipt">{t("movReceipt")}</option>
                    <option value="opening">{t("movOpening")}</option>
                  </NativeSelect>
                </div>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="adj-bucket">{t(mode === "move" ? "moveDirection" : "bucket")}</Label>
                <NativeSelect
                  id="adj-bucket"
                  value={draft.bucket}
                  onChange={(e) => patch({ bucket: e.target.value as BatchBucket, ...(mode === "move" ? { rows: [newBatchRow()] } : {}) })}
                  className="min-h-11"
                  aria-describedby={fieldErrors.bucket ? "adj-bucket-error" : undefined}
                >
                  <option value="available">{t(mode === "move" ? "moveToDamaged" : "bucketAvailable")}</option>
                  <option value="damaged">{t(mode === "move" ? "moveToAvailable" : "bucketDamaged")}</option>
                </NativeSelect>
                <FieldError id="adj-bucket-error" messages={fieldMessages(fieldErrors.bucket)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="adj-delta">{t(mode === "move" ? "qty" : "quantityDelta")}</Label>
                <Input
                  id="adj-delta"
                  required
                  value={draft.quantity}
                  onChange={(e) => patch({ quantity: e.target.value })}
                  inputMode={mode === "move" ? "decimal" : "text"}
                  autoComplete="off"
                  className="min-h-11 tabular-nums"
                  aria-describedby={fieldErrors.quantityDelta || fieldErrors.quantity ? "adj-delta-error" : undefined}
                />
                <FieldError id="adj-delta-error" messages={fieldMessages(fieldErrors.quantityDelta ?? fieldErrors.quantity)} />
              </div>
              {target.trackExpiry && draft.quantity.trim() !== "" ? (
                <ProductBatchFields
                  key={incoming ? "in" : "out"}
                  id="adj-batch"
                  productId={target.productId}
                  warehouseId={draft.warehouseId || target.warehouseId}
                  bucket={draft.bucket}
                  rows={draft.rows}
                  onChange={(rows) => patch({ rows })}
                  target={draft.quantity}
                  allowNew={incoming}
                  warnExpired={incoming}
                  errors={fieldErrors.batches}
                />
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="adj-reason">{t("reason")}</Label>
                <Input
                  id="adj-reason"
                  name="reason"
                  defaultValue={preset?.reason ?? ""}
                  className="min-h-11"
                  aria-describedby={fieldErrors.reason ? "adj-reason-error" : undefined}
                />
                <FieldError id="adj-reason-error" messages={fieldMessages(fieldErrors.reason)} />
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
                {pending ? tCommon("saving") : t(mode === "move" ? "moveApply" : "applyAdjustment")}
              </Button>
            </div>
          </form>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}