"use client";

import { Plus, X } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useOptimistic, useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { supplierReturnCreateSchema } from "@/lib/procurement/schemas";
import { createSupplierReturnAction } from "@/app/(dashboard)/procurement/debit-notes/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { ProductBatchFields } from "@/components/inventory/batch-fields";
import { useActionCall } from "@/components/settings/use-action-call";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { formatNumber } from "@/lib/format";
import { batchRowsPayload, batchTotal, newBatchRow, plainQuantity, unitsOrNull, type BatchBucket, type BatchRow } from "@/lib/inventory/batch-rows";
import { SUPPLIER_RETURN_REASONS, type SupplierReturnReason } from "@/lib/procurement/schemas";

type PoLine = { productId: string; sku: string; name: string; received: string; unitCost: string; taxRate: string; trackExpiry: boolean };
export type CreateDebitNoteData = {
  suppliers: { id: string; name: string; currency: string }[];
  moreSuppliers: boolean;
  warehouses: { id: string; code: string; name: string }[];
  baseCurrency: string | null;
  supplierId: string;
  orders: { id: string; poNumber: string }[];
  po: { id: string; warehouseId: string | null; lines: PoLine[] } | null;
};
type Draft = {
  key: string; productId: string; sku: string; name: string; trackExpiry: boolean; received: string | null; quantity: string; bucket: BatchBucket; unitCost: string; taxRate: string; batches: BatchRow[];
};
const isPositive = (v: string) => /[1-9]/.test(v);

const toDraft = (l: PoLine, received: string | null): Draft => ({
  key: crypto.randomUUID(), productId: l.productId, sku: l.sku, name: l.name, trackExpiry: l.trackExpiry, received, quantity: "", bucket: "available",
  unitCost: plainQuantity(l.unitCost), taxRate: plainQuantity(l.taxRate), batches: [newBatchRow()],
});

export function DebitNoteCreateSheet({
  data,
  onChoose,
  onSaved,
  onClose,
}: {
  data: CreateDebitNoteData;
  onChoose: (choice: { supplierId: string; poId: string }) => void;
  onSaved: (supplierReturnId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations("debitNotes");
  const [loading, startLoading] = useTransition();
  // The pick shows at once; the server then sends that supplier's orders and lines.
  const [choice, setChoice] = useOptimistic({ supplierId: data.supplierId, poId: data.po?.id ?? "" });
  const choose = (next: { supplierId: string; poId: string }) =>
    startLoading(() => {
      setChoice(next);
      onChoose(next);
    });
  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("createTitle")}</SheetTitle>
          <SheetDescription>{t("createHint")}</SheetDescription>
        </SheetHeader>
        <div className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="dn-supplier">{t("supplier")}</Label>
            <NativeSelect id="dn-supplier" className="min-h-11" value={choice.supplierId} disabled={loading} onChange={(e) => choose({ supplierId: e.target.value, poId: "" })}>
              <option value="">{t("pickSupplier")}</option>
              {data.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </NativeSelect>
            {data.moreSuppliers ? <p className="text-xs text-muted-foreground">{t("moreSuppliers")}</p> : null}
          </div>
          {data.supplierId ? (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="dn-po">{t("po")}</Label>
                <NativeSelect id="dn-po" className="min-h-11 tabular-nums" value={choice.poId} disabled={loading} aria-describedby="dn-po-hint" onChange={(e) => choose({ supplierId: data.supplierId, poId: e.target.value })}>
                  <option value="">{t("noPo")}</option>
                  {data.orders.map((o) => <option key={o.id} value={o.id}>{o.poNumber}</option>)}
                </NativeSelect>
                <p id="dn-po-hint" className="text-xs text-muted-foreground">{t("poHint")}</p>
              </div>
              {/* Another supplier or order means other goods and prices: the lines start over. */}
              <fieldset disabled={loading} aria-busy={loading} className="min-w-0">
                <DraftForm key={`${data.supplierId}|${data.po?.id ?? ""}`} data={data} onSaved={onSaved} />
              </fieldset>
            </>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function DraftForm({ data, onSaved }: { data: CreateDebitNoteData; onSaved: (id: string) => void }) {
  const t = useTranslations("debitNotes");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const { po } = data;
  const supplierCurrency = data.suppliers.find((s) => s.id === data.supplierId)?.currency ?? "";
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "debit-note", labels: { lines: t("items") } });
  const [lines, setLines] = useState<Draft[]>(() => (po?.lines ?? []).map((l) => toDraft(l, l.received)));
  const [warehouseId, setWarehouseId] = useState(po?.warehouseId ?? data.warehouses[0]?.id ?? "");
  const [reason, setReason] = useState<SupplierReturnReason>("damaged");
  const [currency, setCurrency] = useState("");
  const call = useActionCall(setError);
  const key = useRef(newIdempotencyKey());
  const documentCurrency = (currency.trim() || supplierCurrency).toUpperCase();
  const foreign = !po && data.baseCurrency !== null && documentCurrency.length === 3 && documentCurrency !== data.baseCurrency;
  const setLine = (lineKey: string, patch: Partial<Draft>) => setLines((prev) => prev.map((l) => (l.key === lineKey ? { ...l, ...patch } : l)));

  const isAmount = (v: string) => { const n = unitsOrNull(v.trim() || "0"); return n !== null && n >= BigInt(0); };
  // Lines of an order come prefilled and may stay empty; a product picked by hand was meant to go back.
  const isSent = (l: Draft) => !po || !isAmount(l.quantity) || isPositive(l.quantity);
  const sentRows = (l: Draft) => (l.trackExpiry ? Math.max(1, batchRowsPayload(l.batches, l.quantity).filter((b) => isPositive(b.quantity)).length) : 1);
  const pathOf = (l: Draft) => (isSent(l) ? `lines.${lines.slice(0, lines.indexOf(l)).filter(isSent).reduce((n, x) => n + sentRows(x), 0)}` : null);
  useClearOnRowChange(fields.clear, "lines", lines.filter(isSent).map((l) => `${l.key}:${sentRows(l)}`).join(" "));

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setError(null);
    // Checked on the rows as typed: a product with expiry dates is sent as one line per batch.
    const wrong = Object.fromEntries(
      lines.flatMap((l) => {
        const path = pathOf(l);
        if (!path) return [];
        const quantity = l.quantity.trim() === "" ? "required" : !isAmount(l.quantity) ? "invalid_decimal" : !isPositive(l.quantity) ? "not_positive" : null;
        const cost = l.unitCost.trim() === "" ? "required" : !isAmount(l.unitCost) ? "invalid_decimal" : null;
        return [...(quantity ? [[`${path}.quantity`, quantity]] : []), ...(cost ? [[`${path}.unitCost`, cost]] : []), ...(isAmount(l.taxRate) ? [] : [[`${path}.taxRate`, "invalid_percent"]])];
      })
    );
    if (Object.keys(wrong).length > 0) return fields.show(wrong);
    const used = lines.filter(isSent);
    if (used.length === 0) return setError(fields.say(t("needLines")));
    const uneven = used.find((l) => l.trackExpiry && !batchTotal(l.batches, l.quantity)?.matches);
    if (uneven) return setError(fields.say(t("batchTotal", { sku: uneven.sku })));
    const payload = used.flatMap((l) => {
      const base = { productId: l.productId, sourceBucket: l.bucket, unitCost: l.unitCost.trim(), taxRate: l.taxRate.trim() || "0" };
      // Each batch is a line of its own on the debit note.
      return l.trackExpiry
        ? batchRowsPayload(l.batches, l.quantity).filter((b) => isPositive(b.quantity)).map((b) => ({ ...base, batchId: b.batchId ?? null, quantity: b.quantity }))
        : [{ ...base, batchId: null, quantity: l.quantity.trim() }];
    });
    const input = {
      supplierId: data.supplierId,
      purchaseOrderId: po?.id ?? null,
      warehouseId,
      reason,
      notes: String(fd.get("notes") ?? "") || null,
      currency: po ? null : currency.trim().toUpperCase() || null,
      exchangeRate: foreign ? String(fd.get("exchangeRate") ?? "").trim() || null : null,
      lines: payload,
      idempotencyKey: key.current,
    };
    if (!fields.validate(supplierReturnCreateSchema, input)) return;
    startTransition(async () => {
      const res = await call(() => createSupplierReturnAction(input));
      if (!res) return;
      if (!res.ok) {
        setError(fields.report(res));
        return;
      }
      key.current = newIdempotencyKey();
      fields.saved(t("saved"));
      onSaved(res.data.supplierReturnId);
    });
  }

  return (
    <ErrorForm form={fields} onSubmit={submit} noValidate className="space-y-4">
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={pending} className="min-w-0 space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="dn-warehouse">{t("warehouse")}</Label>
            <NativeSelect
              id="dn-warehouse" data-field="warehouseId"
              className="min-h-11"
              value={warehouseId}
              onChange={(e) => {
                setWarehouseId(e.target.value);
                // Batches are listed per location.
                setLines((prev) => prev.map((l) => ({ ...l, batches: [newBatchRow()] })));
              }}
            >
              {data.warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="dn-reason">{t("reasonLabel")}</Label>
            <NativeSelect id="dn-reason" data-field="reason" className="min-h-11" value={reason} onChange={(e) => setReason(e.target.value as SupplierReturnReason)}>
              {SUPPLIER_RETURN_REASONS.map((r) => <option key={r} value={r}>{t(`reason.${r}`)}</option>)}
            </NativeSelect>
          </div>
          {po ? null : (
            <div className="space-y-1.5">
              <Label htmlFor="dn-currency">{t("currency")}</Label>
              <Input id="dn-currency" data-field="currency" maxLength={3} autoComplete="off" placeholder={supplierCurrency} className="min-h-11 font-mono uppercase" value={currency} aria-describedby="dn-currency-hint" onChange={(e) => setCurrency(e.target.value)} />
              <p id="dn-currency-hint" className="text-xs text-muted-foreground">{t("currencyHint")}</p>
            </div>
          )}
          {foreign ? (
            <div className="space-y-1.5">
              <Label htmlFor="dn-rate">{t("exchangeRate", { currency: data.baseCurrency ?? "" })}</Label>
              <Input id="dn-rate" name="exchangeRate" inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" aria-describedby="dn-rate-hint" />
              <p id="dn-rate-hint" className="text-xs text-muted-foreground">{t("exchangeRateHint")}</p>
            </div>
          ) : null}
        </div>

        <section className="space-y-3">
          <h3 className="text-sm font-medium">{t("items")}</h3>
          {po ? (
            lines.length === 0 ? <p className="text-sm text-muted-foreground">{t("nothingReceived")}</p> : null
          ) : (
            <SkuCombobox label={t("addProduct")} purpose="purchase" warehouseId={warehouseId} excludeBundles onPick={(hit) => setLines((prev) => [...prev, { ...toDraft({ productId: hit.id, sku: hit.sku, name: hit.name, received: "0", unitCost: "", taxRate: hit.defaultTaxRate ?? "0", trackExpiry: hit.trackExpiry }, null), quantity: "1" }])} />
          )}
          {lines.map((l, index) => {
            const id = `dn-line-${index}`;
            const path = pathOf(l);
            return (
              <div key={l.key} role="group" aria-label={t("row", { n: index + 1, sku: l.sku })} className="space-y-3 rounded-md border p-3">
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 text-sm">
                    <span className="break-all font-mono tabular-nums">{l.sku}</span> · <span className="text-muted-foreground">{l.name}</span>
                    {l.received === null ? null : <span className="block text-xs tabular-nums text-muted-foreground">{t("received", { quantity: formatNumber(l.received, locale) })}</span>}
                  </p>
                  <div className="flex shrink-0">
                    <Button type="button" variant="ghost" size="icon" className="size-11 cursor-pointer" aria-label={t("addRow", { sku: l.sku })} onClick={() => setLines((prev) => prev.flatMap((x) => (x.key === l.key ? [x, { ...x, key: crypto.randomUUID(), quantity: "", bucket: x.bucket === "available" ? "damaged" : "available", batches: [newBatchRow()] }] : [x])))}>
                      <Plus className="size-4" aria-hidden="true" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon" className="size-11 cursor-pointer" aria-label={t("removeRow", { n: index + 1 })} onClick={() => { setLines((prev) => prev.filter((x) => x.key !== l.key)); fields.clear("lines"); }}>
                      <X className="size-4" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${id}-qty`}>{t("quantity")}</Label>
                    <Input id={`${id}-qty`} data-field={path ? `${path}.quantity` : undefined} inputMode="decimal" autoComplete="off" placeholder="0" className="min-h-11 tabular-nums" value={l.quantity} onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${id}-bucket`}>{t("bucket")}</Label>
                    <NativeSelect id={`${id}-bucket`} data-field={path ? `${path}.sourceBucket` : undefined} className="min-h-11" value={l.bucket} onChange={(e) => setLine(l.key, { bucket: e.target.value as BatchBucket, batches: [newBatchRow()] })}>
                      <option value="available">{t("bucketAvailable")}</option>
                      <option value="damaged">{t("bucketDamaged")}</option>
                    </NativeSelect>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${id}-cost`}>{t("unitCost")}</Label>
                    <Input id={`${id}-cost`} data-field={path ? `${path}.unitCost` : undefined} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" value={l.unitCost} onChange={(e) => setLine(l.key, { unitCost: e.target.value })} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${id}-tax`}>{t("taxRate")}</Label>
                    <Input id={`${id}-tax`} data-field={path ? `${path}.taxRate` : undefined} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" value={l.taxRate} onChange={(e) => setLine(l.key, { taxRate: e.target.value })} />
                  </div>
                </div>
                {l.trackExpiry && isPositive(l.quantity) ? (
                  <ProductBatchFields id={`${id}-batch`} productId={l.productId} warehouseId={warehouseId} bucket={l.bucket} rows={l.batches} onChange={(batches) => setLine(l.key, { batches })} target={l.quantity} />
                ) : null}
              </div>
            );
          })}
          <FormFieldError form={fields} name="lines" />
        </section>

        <div className="space-y-1.5">
          <Label htmlFor="dn-notes">{t("notes")}</Label>
          <Textarea id="dn-notes" name="notes" rows={2} maxLength={1000} />
        </div>
        <Button type="submit" className="min-h-11 w-full cursor-pointer">{pending ? tCommon("saving") : t("save")}</Button>
      </fieldset>
    </ErrorForm>
  );
}
