"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors, type FormErrors } from "@/components/forms/use-form-errors";
import { purchaseOrderSaveSchema, supplierPaymentSchema } from "@/lib/procurement/schemas";
import type { ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import {
  recordSupplierPaymentAction,
  savePurchaseOrderAction,
  transitionPurchaseOrderAction,
  voidSupplierPaymentAction,
} from "@/app/(dashboard)/procurement/actions";
import { BillScanPanel, type ScannedPurchase } from "@/components/ai/bill-scan-panel";
import { useAiRequest } from "@/components/ai/use-ai-request";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import type { PurchaseOrderDetail, ReceivingDetail, SupplierListItem } from "@/lib/procurement/dto";
import { PAYMENT_METHODS } from "@/lib/procurement/schemas";

import { ReceivingDrawer } from "./receiving-drawer";

type LineDraft = { key: string; productId: string; sku: string; name: string; quantity: string; unitPrice: string; taxRate: string; supplierSku: string | null };

/** YYYY-MM-DD in the browser's own time zone. */
const localToday = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10);

function linesFrom(po: PurchaseOrderDetail | null): LineDraft[] {
  if (!po) return [{ key: "new-1", productId: "", sku: "", name: "", quantity: "1", unitPrice: "", taxRate: "0", supplierSku: null }];
  return po.lines.map((l) => ({
    key: l.id,
    productId: l.productId,
    sku: l.sku,
    name: l.name,
    quantity: l.quantityOrdered,
    unitPrice: l.unitPrice,
    taxRate: l.taxRate,
    supplierSku: l.supplierSku,
  }));
}

export function PoDrawer({
  mode,
  po,
  receiving,
  suppliers,
  warehouses,
  baseCurrency,
  billScanCost,
  canManage,
  canReceive,
  canPay,
  canVoidPayment,
  historySlot,
  onClose,
}: {
  mode: "create" | "edit";
  po: PurchaseOrderDetail | null;
  /** The same server read warehouse staff get, so both receiving paths show identical quantities. */
  receiving: ReceivingDetail | null;
  suppliers: SupplierListItem[];
  warehouses: WarehouseDTO[];
  baseCurrency: string | null;
  billScanCost: number;
  canManage: boolean;
  canReceive: boolean;
  canPay: boolean;
  canVoidPayment: boolean;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("procurement");
  const tCommon = useTranslations("common");
  const tErrors = useTranslations("errors");
  const locale = useLocale();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "purchase-order", labels: { lines: t("lines") } });
  const payFields = useFormErrors({ groupKey: "supplier-payment" });
  const [notice, setNotice] = useState<string | null>(null);
  const [lines, setLines] = useState<LineDraft[]>(() => linesFrom(po));
  const [showReceive, setShowReceive] = useState(false);
  const [currency, setCurrency] = useState(po?.currency ?? baseCurrency ?? "");
  const [rate, setRate] = useState(po?.exchangeRate ?? "");
  const [supplierId, setSupplierId] = useState(po?.supplierId ?? "");
  const [notes, setNotes] = useState(po?.notes ?? "");
  /** The bill's supplier, which may be beyond the first page of the list below. */
  const [scannedSupplier, setScannedSupplier] = useState<ScannedPurchase["supplier"]>(null);
  const billScan = useAiRequest();
  const saveKey = useRef(newIdempotencyKey());
  const payKey = useRef(newIdempotencyKey());
  const lineSeq = useRef(1);

  useClearOnRowChange(fields.clear, "lines", lines.filter((l) => l.productId).map((l) => l.key).join(" "));
  const open = mode === "create" || Boolean(po);
  const isDraft = !po || po.status === "draft";
  useEffect(() => {
    setLines(linesFrom(po));
    if (po) {
      setCurrency(po.currency);
      setRate(po.exchangeRate ?? "");
      setSupplierId(po.supplierId);
      setNotes(po.notes ?? "");
    }
  }, [po]);

  const foreign = Boolean(baseCurrency) && currency.length === 3 && currency.toUpperCase() !== baseCurrency;

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  /** A dropped connection: the server may have done the work, so keep the form and its key. A refresh would replace unsaved lines. */
  const lost = (text: string, refresh = true) => (err: unknown) => {
    console.error("[procurement] no reply from the server", err);
    setError(text);
    if (refresh) router.refresh();
    return null;
  };

  /** The key was already used with other values: an earlier try went through although its reply was lost. */
  function failKeyed(result: ActionFailure, text: string, form: FormErrors) {
    if (result.error === "idempotency_conflict") setError(form.say(text));
    else setError(form.report(result));
  }

  /** Fills the unsaved form from a scanned bill; the buyer still reviews and saves it. */
  function applyBill(bill: ScannedPurchase) {
    if (bill.supplier) {
      setScannedSupplier(bill.supplier);
      setSupplierId(bill.supplier.id);
    }
    if (bill.currency !== currency.toUpperCase()) {
      setCurrency(bill.currency);
      setRate("");
    }
    if (bill.notes && !notes.trim()) setNotes(bill.notes);
    setLines(bill.lines.map((l) => {
      lineSeq.current += 1;
      return { ...l, key: `new-${lineSeq.current}` };
    }));
    setError(null);
  }

  /** The item's own tax rate is only a start: the supplier's bill may say something else. */
  function pickProduct(lineKey: string, hit: ProductSearchHit | null) {
    setLines((current) =>
      current.map((line) =>
        line.key === lineKey
          ? { ...line, productId: hit?.id ?? "", sku: hit?.sku ?? "", name: hit?.name ?? "", supplierSku: hit?.id === line.productId ? line.supplierSku : null, ...(hit && hit.id !== line.productId ? { taxRate: hit.defaultTaxRate ?? "0" } : {}) }
          : line
      )
    );
  }

  function onSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const fd = new FormData(event.currentTarget);
    const parsedLines = lines
      .filter((l) => l.productId)
      .map((l) => ({
        productId: l.productId,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        taxRate: l.taxRate || "0",
        supplierSku: l.supplierSku,
      }));
    if (parsedLines.length === 0) {
      setError(fields.say(t("poNeedLines")));
      return;
    }
    setError(null);
    setNotice(null);
    const input = {
      purchaseOrderId: po?.id,
      expectedUpdatedAt: po?.updatedAt,
      idempotencyKey: po ? undefined : saveKey.current,
      supplierId,
      warehouseId: String(fd.get("warehouseId") ?? ""),
      currency: currency.toUpperCase(),
      exchangeRate: foreign && rate.trim() ? rate.trim() : undefined,
      shippingTotal: String(fd.get("shippingTotal") ?? "0") || "0",
      expectedAt: String(fd.get("expectedAt") ?? "") || null,
      notes: notes || null,
      lines: parsedLines,
    };
    if (!fields.validate(purchaseOrderSaveSchema, input)) return;
    startTransition(async () => {
      const result = await savePurchaseOrderAction(input).catch(lost(po ? t("editLost") : t("saveLost"), !po));
      if (!result) return;
      if (!result.ok) {
        failKeyed(result, t("saveConflict"), fields);
        return;
      }
      fields.saved();
      router.refresh();
      if (mode === "create") {
        router.push(`/procurement?poId=${result.data.purchaseOrderId}`, { scroll: false });
      }
    });
  }

  function onTransition(action: "send" | "cancel" | "delete") {
    if (!canManage || !po) return;
    const reason = action === "cancel" ? window.prompt(t("cancelReasonPrompt")) : null;
    if (action === "cancel" && reason === null) return;
    if (action === "cancel" && (reason ?? "").trim().length < 3) {
      setError(t("cancelReasonShort"));
      return;
    }
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await transitionPurchaseOrderAction({
        purchaseOrderId: po.id,
        action,
        reason: reason ?? undefined,
        expectedUpdatedAt: po.updatedAt,
      }).catch(lost(tErrors("noReply")));
      if (!result) return;
      if (!result.ok) {
        fail(result);
        return;
      }
      if (action === "delete") onClose();
      router.refresh();
    });
  }

  function onPay(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canPay || !po) return;
    const form = event.currentTarget;
    const fd = new FormData(form);
    setError(null);
    setNotice(null);
    const input = {
      purchaseOrderId: po.id,
      amount: String(fd.get("amount") ?? ""),
      method: String(fd.get("method") ?? "bank_transfer") as (typeof PAYMENT_METHODS)[number],
      reference: String(fd.get("reference") ?? "") || null,
      notes: String(fd.get("notes") ?? "") || null,
      paidAt: String(fd.get("paidAt") ?? ""),
      idempotencyKey: payKey.current,
    };
    if (!payFields.validate(supplierPaymentSchema, input)) return;
    startTransition(async () => {
      const result = await recordSupplierPaymentAction(input).catch(lost(t("paymentLost")));
      if (!result) return;
      if (!result.ok) {
        failKeyed(result, t("paymentConflict"), payFields);
        return;
      }
      payKey.current = newIdempotencyKey();
      form.reset();
      payFields.saved(t("paymentRecorded"));
      router.refresh();
    });
  }

  function onVoidPayment(paymentId: string) {
    if (!canVoidPayment) return;
    const reason = window.prompt(t("voidReasonPrompt"));
    if (!reason) return;
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await voidSupplierPaymentAction({ paymentId, reason }).catch(lost(tErrors("noReply")));
      if (!result) return;
      if (!result.ok) fail(result);
      else router.refresh();
    });
  }

  return (
    <>
      <Sheet open={open && !showReceive} onOpenChange={(v) => !v && onClose()}>
        <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-xl">
          <SheetHeader className="space-y-1 pr-14 text-left">
            <SheetTitle>{mode === "create" ? t("createPo") : <span className="font-mono tabular-nums">{po?.poNumber}</span>}</SheetTitle>
            <SheetDescription>
              {po ? <StatusBadge tone="info">{t(`poStatus.${po.status}` as "poStatus.draft")}</StatusBadge> : t("poCreateHint")}
            </SheetDescription>
          </SheetHeader>
          <div className="flex-1 space-y-4 p-4 pt-2">
            {error ? <Alert variant="destructive">{error}</Alert> : null}
            {notice ? <Alert>{notice}</Alert> : null}
            {po && !isDraft ? (
              <div className="grid grid-cols-2 gap-2 text-sm">
                <PoStat label={t("total")} value={formatMoney(po.total, po.currency, locale)} />
                {/[1-9]/.test(po.amountDebited) ? <PoStat label={t("amountDebited")} value={formatMoney(po.amountDebited, po.currency, locale)} /> : null}
                <PoStat label={t("balanceDue")} value={formatMoney(po.balanceDue, po.currency, locale)} />
              </div>
            ) : null}
            {mode === "create" && !po && canManage ? <BillScanPanel cost={billScanCost} supplierId={supplierId} request={billScan} onApply={applyBill} /> : null}
            <ErrorForm form={fields} className="space-y-4" onSubmit={onSave}>
              <div className="space-y-1">
                <Label htmlFor="po-supplier">{t("supplier")}</Label>
                <NativeSelect id="po-supplier" name="supplierId" required className="min-h-11" value={supplierId} onChange={(e) => {
                  setSupplierId(e.target.value);
                  // Item codes belong to the supplier they were read from.
                  setLines((ls) => ls.map((l) => ({ ...l, supplierSku: null })));
                }} disabled={!canManage || !isDraft}>
                  <option value="">{t("pickSupplier")}</option>
                  {po && !suppliers.some((s) => s.id === po.supplierId) ? <option value={po.supplierId}>{po.supplierName}</option> : null}
                  {scannedSupplier && scannedSupplier.id !== po?.supplierId && !suppliers.some((s) => s.id === scannedSupplier.id) ? (
                    <option value={scannedSupplier.id}>{scannedSupplier.name}</option>
                  ) : null}
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="po-wh">{t("warehouse")}</Label>
                  <NativeSelect key={po?.id ?? "new"} id="po-wh" name="warehouseId" required className="min-h-11" defaultValue={po?.warehouseId ?? ""} disabled={!canManage || !isDraft}>
                    {warehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.code}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="po-currency">{t("currency")}</Label>
                  <Input id="po-currency" name="currency" required maxLength={3} className="min-h-11 font-mono uppercase" value={currency} onChange={(e) => {
                    setCurrency(e.target.value);
                    setRate("");
                  }} disabled={!canManage || !isDraft} />
                </div>
              </div>
              {foreign && canManage && isDraft ? (
                <div className="space-y-1">
                  <Label htmlFor="po-rate">{t("exchangeRate", { from: currency.toUpperCase(), to: baseCurrency ?? "" })}</Label>
                  <Input id="po-rate" data-field="exchangeRate" inputMode="decimal" className="min-h-11 tabular-nums" value={rate} onChange={(e) => setRate(e.target.value)} aria-describedby="po-rate-hint" />
                  <p id="po-rate-hint" className="text-xs text-muted-foreground">{t("exchangeRateHint")}</p>
                </div>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="po-ship">{t("shippingTotal")}</Label>
                  <Input key={po?.id ?? "new"} id="po-ship" name="shippingTotal" className="min-h-11 tabular-nums" defaultValue={po?.shippingTotal ?? "0"} disabled={!canManage || !isDraft} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="po-expected">{t("expectedAt")}</Label>
                  <Input key={po?.id ?? "new"} id="po-expected" name="expectedAt" type="date" className="min-h-11" defaultValue={po?.expectedAt ?? ""} disabled={!canManage || !isDraft} />
                </div>
              </div>
              {isDraft && canManage ? (
                <div className="space-y-3">
                  <h3 className="text-sm font-medium">{t("lines")}</h3>
                  {lines.map((line, index) => {
                    // Rows without a product are not sent.
                    const path = line.productId ? `lines.${lines.slice(0, index).filter((l) => l.productId).length}` : null;
                    return (
                    <div key={line.key} className="space-y-2 rounded-md border p-3">
                      <SkuCombobox label={t("pickProduct")} purpose="purchase" onPick={(hit) => pickProduct(line.key, hit)} excludeBundles />
                      {line.sku ? (
                        <p className="text-sm">
                          <span className="font-mono tabular-nums">{line.sku}</span> · <span className="text-muted-foreground">{line.name}</span>
                        </p>
                      ) : null}
                      <div className="grid grid-cols-3 gap-2">
                        <div className="space-y-1">
                          <Label htmlFor={`po-${line.key}-quantity`} className="text-xs text-muted-foreground">{t("quantity")}</Label>
                          <Input id={`po-${line.key}-quantity`} data-field={path ? `${path}.quantity` : undefined} inputMode="decimal" value={line.quantity} onChange={(e) => setLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, quantity: e.target.value } : l)))} className="min-h-11 tabular-nums text-foreground" disabled={!canManage} />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`po-${line.key}-unitPrice`} className="text-xs text-muted-foreground">{t("unitPrice")}</Label>
                          <Input id={`po-${line.key}-unitPrice`} data-field={path ? `${path}.unitPrice` : undefined} inputMode="decimal" value={line.unitPrice} onChange={(e) => setLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, unitPrice: e.target.value } : l)))} className="min-h-11 tabular-nums text-foreground" disabled={!canManage} />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`po-${line.key}-taxRate`} className="text-xs text-muted-foreground">{t("taxRate")}</Label>
                          <Input id={`po-${line.key}-taxRate`} data-field={path ? `${path}.taxRate` : undefined} inputMode="decimal" value={line.taxRate} onChange={(e) => setLines((ls) => ls.map((l) => (l.key === line.key ? { ...l, taxRate: e.target.value } : l)))} className="min-h-11 tabular-nums text-foreground" disabled={!canManage} />
                        </div>
                      </div>
                      {lines.length > 1 ? (
                        <Button type="button" variant="ghost" className="min-h-11" onClick={() => { setLines((ls) => ls.filter((l) => l.key !== line.key)); fields.clear("lines"); }}>
                          {tCommon("remove")}
                        </Button>
                      ) : null}
                    </div>
                    );
                  })}
                  <FormFieldError form={fields} name="lines" />
                  <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => {
                    lineSeq.current += 1;
                    const key = `new-${lineSeq.current}`;
                    setLines((ls) => [...ls, { key, productId: "", sku: "", name: "", quantity: "1", unitPrice: "", taxRate: "0", supplierSku: null }]);
                  }}>
                    {t("addLine")}
                  </Button>
                </div>
              ) : po ? (
                <ul className="space-y-1 text-sm">
                  {po.lines.map((l) => (
                    <li key={l.id} className="flex justify-between gap-2 tabular-nums">
                      <span className="font-mono">{l.sku}</span>
                      <span>
                        {formatNumber(l.quantityReceived, locale)}/{formatNumber(l.quantityOrdered, locale)} · {formatMoney(l.lineTotal, po.currency, locale)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="space-y-1">
                <Label htmlFor="po-notes">{t("notes")}</Label>
                <Textarea id="po-notes" name="notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} disabled={!canManage || !isDraft} />
              </div>
              {canManage && isDraft ? (
                <Button type="submit" className="min-h-11 w-full" disabled={pending || billScan.pending}>
                  {pending ? tCommon("saving") : tCommon("save")}
                </Button>
              ) : null}
            </ErrorForm>
            {canManage && po?.status === "draft" ? (
              <Button type="button" className="min-h-11 w-full" disabled={pending} onClick={() => onTransition("send")}>
                {t("sendPo")}
              </Button>
            ) : null}
            {canReceive && receiving && (receiving.status === "sent" || receiving.status === "partially_received") ? (
              <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => setShowReceive(true)}>
                {t("receiveGoods")}
              </Button>
            ) : null}
            {canManage && po?.lines.some((l) => /[1-9]/.test(l.quantityReceived)) ? (
              <Button variant="outline" className="min-h-11 w-full" asChild>
                <Link href={`/procurement/debit-notes?new=1&forSupplier=${po.supplierId}&forPo=${po.id}`}>{t("returnToSupplier")}</Link>
              </Button>
            ) : null}
            {canManage && po && po.status !== "completed" && po.status !== "cancelled" ? (
              <Button type="button" variant="destructive" className="min-h-11 w-full" disabled={pending} onClick={() => onTransition("cancel")}>
                {t("cancelPo")}
              </Button>
            ) : null}
            {canManage && po?.status === "draft" ? (
              <Button type="button" variant="ghost" className="min-h-11 w-full text-destructive" disabled={pending} onClick={() => onTransition("delete")}>
                {t("deletePo")}
              </Button>
            ) : null}
            {canPay && po && Number(po.balanceDue) > 0 && po.status !== "draft" ? (
              <ErrorForm form={payFields} className="space-y-3 border-t pt-4" onSubmit={onPay}>
                <h3 className="text-sm font-medium">{t("recordPayment")}</h3>
                <div className="grid grid-cols-2 gap-2">
                  <div className="space-y-1">
                    <Label htmlFor="po-pay-amount" className="text-sm font-normal">{t("amount")} ({po.currency})</Label>
                    <Input id="po-pay-amount" name="amount" inputMode="decimal" className="min-h-11 tabular-nums" required />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="po-pay-paidAt" className="text-sm font-normal">{t("paidOn")}</Label>
                    <Input id="po-pay-paidAt" name="paidAt" type="date" className="min-h-11 tabular-nums" defaultValue={localToday()} max={localToday()} required />
                  </div>
                </div>
                <NativeSelect name="method" aria-label={t("method")} className="min-h-11" defaultValue="bank_transfer">
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {t(`paymentMethod.${m}` as "paymentMethod.bank_transfer")}
                    </option>
                  ))}
                </NativeSelect>
                <Input name="reference" aria-label={t("reference")} placeholder={t("reference")} className="min-h-11" />
                <Textarea name="notes" aria-label={t("notes")} rows={2} placeholder={t("notes")} />
                <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                  {t("recordPayment")}
                </Button>
              </ErrorForm>
            ) : null}
            {po?.payments.length ? (
              <ul className="space-y-2 text-sm">
                {po.payments.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-2 tabular-nums">
                    <span>
                      {formatMoney(p.amount, p.currency, locale)} · {formatDate(p.paidAt, locale)}
                      {p.voidedAt ? ` (${t("voided")})` : null}
                    </span>
                    {canVoidPayment && !p.voidedAt ? (
                      <Button type="button" variant="outline" className="min-h-11" onClick={() => onVoidPayment(p.id)}>
                        {t("voidPayment")}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {historySlot}
          </div>
        </SheetContent>
      </Sheet>
      {showReceive && receiving ? (
        <ReceivingDrawer key={receiving.id} detail={receiving} canReceive={canReceive} warehouses={warehouses} onClose={() => setShowReceive(false)} />
      ) : null}
    </>
  );
}

function PoStat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-muted-foreground">{label}</p>
      <p className="font-medium tabular-nums">{value}</p>
    </div>
  );
}
