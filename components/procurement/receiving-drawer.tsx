"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { goodsReceiptSchema } from "@/lib/procurement/schemas";
import { receivePurchaseOrderAction } from "@/app/(dashboard)/procurement/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { ProductBatchFields } from "@/components/inventory/batch-fields";
import { useActionCall } from "@/components/settings/use-action-call";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { toastError } from "@/components/ui/toaster";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { formatDate, formatNumber } from "@/lib/format";
import { batchRowsPayload, newBatchRow, unitsOrNull, type BatchRow } from "@/lib/inventory/batch-rows";
import type { ReceivingDetail } from "@/lib/procurement/dto";

export function ReceivingDrawer({
  detail,
  canReceive,
  warehouses,
  onClose,
}: {
  detail: ReceivingDetail | null;
  canReceive: boolean;
  warehouses: WarehouseDTO[];
  onClose: () => void;
}) {
  const t = useTranslations("procurement");
  const locale = useLocale();
  const tCommon = useTranslations("common");
  const tBatches = useTranslations("batches");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "goods-receipt", labels: { lines: t("lines"), "lines.*.batches": tBatches("fieldsTitle") } });
  const [notice, setNotice] = useState<string | null>(null);
  const receiptKey = useRef(newIdempotencyKey());
  const [qty, setQty] = useState<Record<string, string>>({});
  const [batchRows, setBatchRows] = useState<Record<string, BatchRow[]>>({});
  const [warehouseId, setWarehouseId] = useState(detail?.warehouseId ?? warehouses[0]?.id ?? "");
  const hasQuantity = (itemId: string) => {
    const typed = (qty[itemId] ?? "").trim();
    return typed !== "" && unitsOrNull(typed) !== BigInt(0);
  };

  const open = Boolean(detail);
  const lines = useMemo(() => detail?.lines ?? [], [detail]);

  const call = useActionCall((lost) => { setError(lost); toastError(lost); });
  useClearOnRowChange(fields.clear, "lines", lines.filter((line) => hasQuantity(line.itemId)).map((line) => line.itemId).join(" "));

  function onReceive(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canReceive || !detail) return;
    const fd = new FormData(event.currentTarget);
    const receiveLines = lines
      .filter((line) => hasQuantity(line.itemId))
      .map((line) => {
        const quantity = (qty[line.itemId] ?? "").trim();
        return { itemId: line.itemId, quantity, batches: line.trackExpiry ? batchRowsPayload(batchRows[line.itemId] ?? [], quantity) : [] };
      });
    if (receiveLines.length === 0) {
      setError(fields.say(t("receiveNoQty")));
      return;
    }
    setError(null);
    const input = {
      purchaseOrderId: detail.id,
      warehouseId: warehouseId || undefined,
      reference: String(fd.get("reference") ?? "") || null,
      notes: String(fd.get("notes") ?? "") || null,
      idempotencyKey: receiptKey.current,
      lines: receiveLines,
    };
    if (!fields.validate(goodsReceiptSchema, input)) return;
    startTransition(async () => {
      const result = await call(() => receivePurchaseOrderAction(input));
      if (!result) return;
      if (!result.ok) {
        setError(fields.report(result));
        return;
      }
      fields.saved();
      setNotice(t("receivedSuccess", { receipt: result.data.receiptNumber }));
      receiptKey.current = newIdempotencyKey();
      setQty({});
      setBatchRows({});
      router.refresh();
    });
  }

  if (!detail) return null;

  return (
    <Sheet open={open} onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle className="font-mono tabular-nums">{detail.poNumber}</SheetTitle>
          <SheetDescription>
            {detail.supplierName} · <StatusBadge tone="info">{t(`poStatus.${detail.status}` as "poStatus.sent")}</StatusBadge>
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-4 p-4 pt-2">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {notice ? <Alert>{notice}</Alert> : null}
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <div>
              <dt className="text-muted-foreground">{t("warehouse")}</dt>
              <dd>{detail.warehouseCode ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("expectedAt")}</dt>
              <dd className="tabular-nums">{formatDate(detail.expectedAt, locale)}</dd>
            </div>
          </dl>
          {detail.receipts.length > 0 ? (
            <section className="space-y-2">
              <h3 className="text-sm font-medium">{t("pastReceipts")}</h3>
              <ul className="space-y-1 text-xs text-muted-foreground">
                {detail.receipts.map((r) => (
                  <li key={r.id} className="font-mono tabular-nums">
                    {r.receiptNumber} · {formatDate(r.receivedAt, locale)}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {canReceive && detail.status !== "cancelled" && detail.status !== "completed" ? (
            <ErrorForm form={fields} className="border-t pt-4" onSubmit={onReceive} noValidate>
              <fieldset disabled={pending} className="min-w-0 space-y-4">
              <h3 className="text-sm font-medium">{t("receiveGoods")}</h3>
              {warehouses.length > 1 ? (
                <div className="space-y-1">
                  <Label htmlFor="rcv-wh">{t("warehouse")}</Label>
                  <NativeSelect
                    id="rcv-wh" data-field="warehouseId"
                    className="min-h-11"
                    value={warehouseId}
                    onChange={(e) => {
                      setWarehouseId(e.target.value);
                      // Batches belong to a location, so start them again.
                      setBatchRows((prev) => Object.fromEntries(Object.keys(prev).map((itemId) => [itemId, [newBatchRow()]])));
                    }}
                  >
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code} — {w.name}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
              <div className="space-y-3">
                {lines.map((line, index) => {
                  // Only lines with a quantity are sent.
                  const path = hasQuantity(line.itemId) ? `lines.${lines.slice(0, index).filter((l) => hasQuantity(l.itemId)).length}` : null;
                  return (
                  <div key={line.itemId} className="rounded-md border p-3">
                    <p className="font-mono text-sm tabular-nums">{line.sku}</p>
                    <p className="text-sm text-muted-foreground">{line.name}</p>
                    <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                      {t("remaining")}: {formatNumber(line.remaining, locale)} ({formatNumber(line.quantityReceived, locale)} / {formatNumber(line.quantityOrdered, locale)})
                    </p>
                    <div className="mt-2 space-y-1">
                      <Label htmlFor={`qty-${line.itemId}`}>{t("qtyToReceive")}</Label>
                      <Input
                        id={`qty-${line.itemId}`}
                        data-field={path ? `${path}.quantity` : undefined}
                        inputMode="decimal"
                        className="min-h-11 tabular-nums"
                        value={qty[line.itemId] ?? ""}
                        onChange={(e) => {
                          setQty((prev) => ({ ...prev, [line.itemId]: e.target.value }));
                          if (line.trackExpiry) setBatchRows((prev) => (prev[line.itemId] ? prev : { ...prev, [line.itemId]: [newBatchRow()] }));
                        }}
                        placeholder="0"
                      />
                    </div>
                    {line.trackExpiry && hasQuantity(line.itemId) && batchRows[line.itemId] ? (
                      <div className="mt-3">
                        <ProductBatchFields
                          id={`batch-${line.itemId}`}
                          productId={line.productId}
                          warehouseId={warehouseId}
                          rows={batchRows[line.itemId]!}
                          onChange={(rows) => setBatchRows((prev) => ({ ...prev, [line.itemId]: rows }))}
                          target={qty[line.itemId]}
                          field={`${path}.batches`}
                          errors={fields.errors[`${path}.batches`]}
                          allowNew
                          warnExpired
                        />
                      </div>
                    ) : null}
                  </div>
                  );
                })}
              </div>
              <div className="space-y-1">
                <Label htmlFor="rcv-ref">{t("reference")}</Label>
                <Input id="rcv-ref" name="reference" className="min-h-11" maxLength={80} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="rcv-notes">{t("notes")}</Label>
                <Textarea id="rcv-notes" name="notes" rows={2} />
              </div>
              <FormFieldError form={fields} name="lines" />
              <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                {pending ? t("receiving") : t("confirmReceive")}
              </Button>
              </fieldset>
            </ErrorForm>
          ) : (
            <Alert>{canReceive ? t("poNotReceivable") : t("readOnlyReceiving")}</Alert>
          )}
          <Button type="button" variant="outline" className="min-h-11 w-full" onClick={onClose}>
            {tCommon("close")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}