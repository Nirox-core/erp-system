"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { lookupProductAction } from "@/app/(dashboard)/catalog/actions";
import { previewDocumentAction, type PreviewDocumentResult } from "@/app/(dashboard)/orders/actions";
import {
  closePosSessionAction,
  createPosRegisterAction,
  openPosSessionAction,
  posCheckoutAction,
  updatePosRegisterAction,
} from "@/app/(dashboard)/pos/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { LineTax, LineTaxSelect, NO_TAX_CHOICE, RatesMissingNotice, SetUpRates, taxChoicePayload, taxChoicePreview, type TaxChoice } from "@/components/commerce/line-tax";
import { isCharged, NoTransportItem, useOwnTaxLabel } from "@/components/commerce/transport-charge";
import { useFocusNext } from "@/components/forms/use-focus-next";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { countsStock } from "@/lib/catalog/stock-counted";
import { formatMoney, formatNumber } from "@/lib/format";
import { currencyMinorUnits, formatUnits, isPlainDecimal, parseUnits, sumUnits } from "@/lib/money/decimal";
import { spreadCartDiscount } from "@/lib/orders/cart-discount";
import type { PosRegisterDto } from "@/lib/orders/dto";
import { POS_PAYMENT_METHODS, posCheckoutSchema, posRegisterCreateSchema, posRegisterUpdateSchema, posSessionCloseSchema, posSessionOpenSchema } from "@/lib/orders/schemas";
import type { TaxCodeTable } from "@/lib/tax/rates";
import type { TransportSettingsDTO } from "@/lib/tax/transport-schemas";

type CartLine = {
  productId: string;
  sku: string;
  name: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  /** null: nothing is counted for this line (a service). */
  available: string | null;
  isService: boolean;
  /** Charged once, by amount: no quantity, and nothing on the bill while the amount is empty or 0. */
  isTransportService: boolean;
  serviceTaxMode: string | null;
} & TaxChoice;

type Tender = { method: (typeof POS_PAYMENT_METHODS)[number]; amount: string; tendered: string; reference: string };

type Receipt = {
  invoiceId: string;
  invoiceNumber: string;
  grandTotal: string;
  changeDue: string;
  currency: string;
  lines: CartLine[];
  replayed: boolean;
};

export function PosScreen({
  registers,
  warehouses,
  canOverridePrice,
  canOverrideTax,
  canSaveTaxOnItem,
  canSetUpTax,
  taxCodes,
  transport,
  canRegisters,
}: {
  registers: PosRegisterDto[];
  warehouses: WarehouseDTO[];
  canOverridePrice: boolean;
  canOverrideTax: boolean;
  canSaveTaxOnItem: boolean;
  canSetUpTax: boolean;
  taxCodes: TaxCodeTable | undefined;
  transport: TransportSettingsDTO | null;
  canRegisters: boolean;
}) {
  const t = useTranslations("pos");
  const tTransport = useTranslations("transport");
  const ownTaxLabel = useOwnTaxLabel();
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const locale = useLocale();
  const router = useRouter();
  const scanRef = useRef<HTMLInputElement>(null);
  const scanQueue = useRef<Promise<void>>(Promise.resolve());
  const previewSeq = useRef(0);
  const [stale, setStale] = useState(false);
  const [scanning, setScanning] = useState(0);
  const checkoutKey = useRef(newIdempotencyKey());
  const sessionKey = useRef(newIdempotencyKey());
  const [registerId, setRegisterId] = useState(registers.find((item) => item.openSession)?.id ?? registers[0]?.id ?? "");
  const register = registers.find((item) => item.id === registerId) ?? null;
  const session = register?.openSession ?? null;
  const [lines, setLines] = useState<CartLine[]>([]);
  const sent = lines.filter(isSent);
  const [askTransport, setAskTransport] = useState(false);
  const focusNext = useFocusNext();
  const [cartDiscount, setCartDiscount] = useState("0");
  const [placeOfSupply, setPlaceOfSupply] = useState("");
  const [payments, setPayments] = useState<Tender[]>([emptyTender()]);
  const [refusal, setRefusal] = useState<ActionFailure | null>(null);
  const [preview, setPreview] = useState<PreviewDocumentResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const checkoutFields = useFormErrors({ groupKey: "pos-checkout", labels: { lines: t("linesLabel"), payments: t("methodLabel") } });
  const sessionFields = useFormErrors({ groupKey: "pos-session" });
  const [notice, setNotice] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [layout, setLayout] = useState<"a4" | "thermal">("a4");
  const [pending, startTransition] = useTransition();
  const [, startPreview] = useTransition();

  const sessionId = session?.id ?? null;
  const minorUnits = session ? currencyMinorUnits(session.currency) : 2;
  useEffect(() => {
    scanRef.current?.focus();
  }, [registerId, receipt, sessionId]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "F2") {
        event.preventDefault();
        scanRef.current?.focus();
      }
      if (event.key === "F8") {
        event.preventDefault();
        document.getElementById("pos-checkout")?.click();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    // Every change invalidates older in-flight previews.
    const seq = ++previewSeq.current;
    setRefusal(null);
    const billed = lines.filter(isSent);
    if (!session || billed.length === 0) {
      setPreview(null);
      setStale(false);
      return;
    }
    setStale(true);
    const payload = documentLines(billed, cartDiscount, canOverridePrice, minorUnits, taxChoicePreview);
    const timer = setTimeout(() => {
      startPreview(async () => {
        const result = await previewDocumentAction({
          surface: "pos",
          registerId: registerId,
          taxProfileId: null,
          b2bAccountId: null,
          placeOfSupply: placeOfSupply.trim() || null,
          reverseCharge: false,
          lines: payload,
        });
        if (seq !== previewSeq.current) return;
        setStale(false);
        if (!result.ok) {
          setPreview(null);
          setRefusal(result);
          setError(message(result));
          return;
        }
        setError(null);
        setPreview(result.data);
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [lines, cartDiscount, placeOfSupply, registerId, session, minorUnits, canOverridePrice, message]);

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function onScan(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = scanRef.current?.value.trim() ?? "";
    if (scanRef.current) scanRef.current.value = "";
    if (!code || !register) return;
    const warehouseId = register.warehouseId;
    setScanning((count) => count + 1);
    // Scans are applied one at a time, in the order they were read.
    scanQueue.current = scanQueue.current.then(async () => {
      const result = await lookupProductAction({ code, warehouseId }).catch(() => null);
      setScanning((count) => count - 1);
      if (!result) {
        setError(t("scanFailed", { code }));
        return;
      }
      if (!result.ok) {
        fail(result);
        return;
      }
      if (!result.data) {
        setError(t("noProductCode", { code }));
        return;
      }
      const hit = result.data;
      setError(null);
      setLines((current) => {
        const found = current.find((line) => line.productId === hit.id);
        if (found) {
          return current.map((line) =>
            line.productId === hit.id && !line.isTransportService && isPlainDecimal(line.quantity)
              ? { ...line, quantity: formatUnits(parseUnits(line.quantity) + parseUnits("1")) }
              : line
          );
        }
        return [
          ...current,
          {
            productId: hit.id,
            sku: hit.sku,
            name: hit.name,
            quantity: "1",
            unitPrice: hit.sellingPrice ?? "",
            discount: "0",
            available: countsStock(hit) ? hit.available : null,
            isService: hit.itemKind === "service",
            isTransportService: hit.isTransportService || hit.id === transport?.defaultService?.id,
            serviceTaxMode: hit.itemKind === "service" ? hit.serviceTaxMode : null,
            ...NO_TAX_CHOICE,
          },
        ];
      });
      // The cashier may be typing in another field by now.
      if (!(document.activeElement instanceof HTMLInputElement)) scanRef.current?.focus();
    });
  }

  function addTransport() {
    const service = transport?.defaultService;
    if (!service) {
      setAskTransport(true);
      // It may have been set up in another tab since this page was opened.
      router.refresh();
      return;
    }
    setAskTransport(false);
    focusNext(`pos-amount-${service.id}`);
    setLines((current) =>
      current.some((line) => line.productId === service.id)
        ? [...current]
        : [
            ...current,
            {
              productId: service.id,
              sku: service.sku,
              name: service.name,
              quantity: "1",
              unitPrice: service.sellingPrice && isCharged(service.sellingPrice) ? formatUnits(parseUnits(service.sellingPrice)) : "",
              discount: "0",
              available: null,
              isService: true,
              isTransportService: true,
              serviceTaxMode: service.serviceTaxMode,
              ...NO_TAX_CHOICE,
            },
          ]
    );
  }

  function changeRegister(next: string) {
    // The cart holds the previous warehouse's availability and prices.
    setRegisterId(next);
    setLines([]);
    setCartDiscount("0");
    setPayments([emptyTender()]);
    setReceipt(null);
    setError(null);
    checkoutFields.clear();
    sessionFields.clear();
  }

  useClearOnRowChange(checkoutFields.clear, "lines", sent.map((line) => line.productId).join(" "));
  useClearOnRowChange(checkoutFields.clear, "payments", payments.map((p) => (p.amount.trim() ? "x" : "-")).join(""));

  function checkout(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || sent.length === 0 || stale || scanning > 0) return;
    if (!preview) {
      // The totals were refused: Checkout says which line is wrong.
      if (refusal) setError(checkoutFields.report(refusal));
      return;
    }
    // One tender left blank means "the whole bill".
    const tenders =
      payments.length === 1 && payments[0] && !payments[0].amount.trim()
        ? [{ ...payments[0], amount: preview.grandTotal }]
        : payments;
    const fd = new FormData(event.currentTarget);
    setError(null);
    // The cart leaves out what is not a number, so these must be caught before they are read as 0.
    const wrong = Object.fromEntries([
      ...sent.flatMap((line, index) => (canOverridePrice && line.discount.trim() && !isPlainDecimal(line.discount) ? [[`lines.${index}.discount`, "invalid_decimal"]] : [])),
      ...(canOverridePrice && cartDiscount.trim() && !isPlainDecimal(cartDiscount) ? [["cartDiscount", "invalid_decimal"]] : []),
    ]);
    if (Object.keys(wrong).length > 0) return checkoutFields.show(wrong);
    const snapshot = sent.map((line) => ({ ...line }));
    const input = {
      registerId,
      lines: documentLines(sent, cartDiscount, canOverridePrice, minorUnits, taxChoicePayload),
      payments: tenders
        .filter((payment) => payment.amount.trim())
        .map((payment) => ({
          method: payment.method,
          amount: payment.amount,
          tendered: payment.method === "cash" && payment.tendered.trim() ? payment.tendered.trim() : undefined,
          reference: payment.reference || null,
        })),
      customer: {
        name: String(fd.get("customerName") ?? "") || null,
        phone: String(fd.get("customerPhone") ?? "") || null,
        email: String(fd.get("customerEmail") ?? "") || null,
        taxId: null,
      },
      placeOfSupply: placeOfSupply.trim() || null,
      notes: String(fd.get("notes") ?? "") || null,
      idempotencyKey: checkoutKey.current,
    };
    if (!checkoutFields.validate(posCheckoutSchema, input)) return;
    startTransition(async () => {
      const result = await posCheckoutAction(input);
      if (!result.ok) {
        setError(checkoutFields.report(result));
        return;
      }
      setReceipt({
        invoiceId: result.data.invoiceId,
        invoiceNumber: result.data.invoiceNumber,
        grandTotal: result.data.grandTotal,
        changeDue: result.data.changeDue,
        currency: preview?.currency ?? session.currency,
        lines: snapshot,
        replayed: result.data.replayed,
      });
      checkoutKey.current = newIdempotencyKey();
      setLines([]);
      setCartDiscount("0");
      setPlaceOfSupply("");
      setPayments([emptyTender()]);
      setPreview(null);
      router.refresh();
    });
  }

  const totals = preview ? splitView(preview.grandTotal, payments) : null;
  const shareText = receipt
    ? t("shareBody", { number: receipt.invoiceNumber, total: formatMoney(receipt.grandTotal, receipt.currency, locale) })
    : "";

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t("title")}</h1>
        <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="pos-register">{t("register")}</Label>
          <NativeSelect id="pos-register" className="min-h-11" value={registerId} onChange={(e) => changeRegister(e.target.value)}>
            {registers.map((item) => (
              <option key={item.id} value={item.id}>{item.code} — {item.name}</option>
            ))}
          </NativeSelect>
        </div>
        {session ? (
          <p className="text-sm tabular-nums text-muted-foreground">{t("sessionOpen", { currency: session.currency })}</p>
        ) : (
          <p className="text-sm text-muted-foreground">{t("sessionClosed")}</p>
        )}
      </div>

      {canRegisters ? (
        <RegisterForms key={register ? `${register.id}:${register.updatedAt}` : "none"} warehouses={warehouses} register={register} onDone={(text) => { setNotice(text); router.refresh(); }} onError={fail} />
      ) : null}

      {register && !session ? (
        <ErrorForm form={sessionFields}
          className="flex flex-wrap items-end gap-2 rounded-md border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            const input = {
              registerId,
              openingFloat: String(fd.get("openingFloat") ?? ""),
              idempotencyKey: sessionKey.current,
            };
            if (!sessionFields.validate(posSessionOpenSchema, input)) return;
            startTransition(async () => {
              const result = await openPosSessionAction(input);
              if (!result.ok) {
                setError(sessionFields.report(result));
                return;
              }
              sessionKey.current = newIdempotencyKey();
              setNotice(result.data.replayed ? t("replayed") : t("sessionStarted"));
              router.refresh();
            });
          }}
        >
          <fieldset disabled={pending} className="flex flex-wrap items-start gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="pos-float">{t("openingFloat")}</Label>
              <Input id="pos-float" name="openingFloat" defaultValue="0" inputMode="decimal" className="min-h-11 w-40 tabular-nums" />
            </div>
            <Button type="submit" className="mt-5 min-h-11">{t("openSession")}</Button>
          </fieldset>
        </ErrorForm>
      ) : null}

      {session ? (
        <ErrorForm form={sessionFields}
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            const input = {
              sessionId: session.id,
              countedCash: String(fd.get("countedCash") ?? ""),
              notes: null,
              idempotencyKey: sessionKey.current,
            };
            if (!sessionFields.validate(posSessionCloseSchema, input)) return;
            startTransition(async () => {
              const result = await closePosSessionAction(input);
              if (!result.ok) {
                setError(sessionFields.report(result));
                return;
              }
              sessionKey.current = newIdempotencyKey();
              setNotice(t("sessionEnded", { variance: result.data.variance }));
              router.refresh();
            });
          }}
        >
          <fieldset disabled={pending} className="flex flex-wrap items-start gap-2">
            <div className="space-y-1.5">
              <Label htmlFor="pos-count">{t("countedCash")}</Label>
              <Input id="pos-count" name="countedCash" inputMode="decimal" required className="min-h-11 w-40 tabular-nums" />
            </div>
            <Button type="submit" variant="outline" className="mt-5 min-h-11">{t("closeSession")}</Button>
          </fieldset>
        </ErrorForm>
      ) : null}

      <form onSubmit={onScan} className="space-y-1.5">
        <Label htmlFor="pos-scan">{t("scanLabel")}</Label>
        <Input id="pos-scan" ref={scanRef} autoFocus autoComplete="off" placeholder={t("scanPlaceholder")} className="min-h-11 font-mono text-base" disabled={!session} />
        <p className="text-xs text-muted-foreground">{t("shortcuts")}</p>
      </form>

      <ErrorForm form={checkoutFields}
        onSubmit={checkout}
        onKeyDown={(event) => {
          // Enter (every barcode scanner sends one) must never complete a sale; use the button or F8.
          if (event.key !== "Enter" || event.target instanceof HTMLButtonElement) return;
          event.preventDefault();
          // After the transport amount the next thing is a scan, not more digits.
          if (event.target instanceof HTMLInputElement && event.target.id.startsWith("pos-amount-")) scanRef.current?.focus();
        }}
        className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]"
      >
        <fieldset disabled={pending || !session} className="space-y-3">
          <ul className="divide-y rounded-md border">
            {lines.map((line) => {
              const index = sent.indexOf(line);
              // An unbilled transport line has no place in what is validated.
              const path = (name: string) => (index < 0 ? undefined : `lines.${index}.${name}`);
              // Hidden while a newer total is on its way: the shown lines may no longer match.
              const tax = !stale && index >= 0 && preview?.lines.length === sent.length ? preview.lines[index] : undefined;
              return (
                <li key={line.productId} className="space-y-2 px-3 py-2 text-sm">
                  <div className="flex justify-between gap-2">
                    <span className="min-w-0 break-all"><span className="font-mono tabular-nums">{line.sku}</span> · {line.name}</span>
                    {line.available !== null ? <span className="tabular-nums text-muted-foreground">{t("available")} {formatNumber(line.available, locale)}</span> : null}
                  </div>
                  {line.isTransportService ? (
                    <div className="max-w-xs space-y-1.5">
                      <Label htmlFor={`pos-amount-${line.productId}`}>{tTransport("amount")}</Label>
                      <Input id={`pos-amount-${line.productId}`} data-field={path("unitPrice")} value={line.unitPrice} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" onChange={(e) => patchLine(setLines, line.productId, { unitPrice: e.target.value })} />
                      {index < 0 ? <p className="text-xs text-muted-foreground">{tTransport("notCharged")}</p> : null}
                    </div>
                  ) : (
                  <div className="grid grid-cols-3 gap-2">
                    <div className="space-y-1"><Input data-field={path("quantity")} aria-label={t("qty")} value={line.quantity} inputMode="decimal" className="min-h-11 tabular-nums" onChange={(e) => patchLine(setLines, line.productId, { quantity: e.target.value })} /></div>
                    <div className="space-y-1"><Input data-field={path("unitPrice")} aria-label={t("price")} value={line.unitPrice} inputMode="decimal" readOnly={!canOverridePrice && !line.isService} className="min-h-11 tabular-nums" onChange={(e) => patchLine(setLines, line.productId, { unitPrice: e.target.value })} /></div>
                    <div className="space-y-1"><Input data-field={path("discount")} aria-label={t("discount")} value={line.discount} inputMode="decimal" readOnly={!canOverridePrice} className="min-h-11 tabular-nums" onChange={(e) => patchLine(setLines, line.productId, { discount: e.target.value })} /></div>
                  </div>
                  )}
                  {tax ? <LineTax code={tax.taxCode} rate={tax.taxRate} fallback={tax.taxFallback} /> : null}
                  {canOverrideTax ? (
                    <LineTaxSelect
                      id={`pos-tax-${line.productId}`}
                      name={line.name}
                      field={index < 0 ? undefined : `lines.${index}`}
                      table={taxCodes}
                      value={line}
                      ownLabel={ownTaxLabel(line.serviceTaxMode)}
                      canSaveOnItem={canSaveTaxOnItem && line.serviceTaxMode !== "same_as_goods"}
                      onChange={({ taxCode, taxReason, saveTaxOnItem }) => patchLine(setLines, line.productId, { taxCode, taxReason, saveTaxOnItem })}
                    />
                  ) : null}
                  <Button type="button" variant="outline" className="min-h-11" onClick={() => { setLines((current) => current.filter((item) => item.productId !== line.productId)); checkoutFields.clear("lines"); }}>{tCommon("remove")}</Button>
                </li>
              );
            })}
            {lines.length === 0 ? <li className="px-3 py-6 text-sm text-muted-foreground">{t("emptyCart")}</li> : null}
          </ul>
          {canOverrideTax ? <SetUpRates table={taxCodes} /> : null}
          {!canOverrideTax && transport?.ratesMissing ? <RatesMissingNotice gst={transport.isGst} /> : null}
          <Button type="button" variant="outline" className="min-h-11" onClick={addTransport}>{tTransport("title")}</Button>
          {askTransport && !transport?.defaultService ? (
            <div role="status" className="rounded-md border p-3">
              <NoTransportItem canSetUp={canSetUpTax} />
            </div>
          ) : null}
          {canOverridePrice ? (
            <div className="space-y-1.5">
              <Label htmlFor="pos-cart-discount">{t("cartDiscount")}</Label>
              <Input id="pos-cart-discount" data-field="cartDiscount" value={cartDiscount} inputMode="decimal" className="min-h-11 max-w-xs tabular-nums" onChange={(e) => setCartDiscount(e.target.value)} />
            </div>
          ) : null}
        </fieldset>

        <fieldset disabled={pending || !session} className="space-y-3 rounded-md border p-3">
          <div className="space-y-1 text-sm" aria-live="polite">
            <p className="flex justify-between tabular-nums"><span>{t("subtotal")}</span><span>{formatMoney(preview?.subtotal, preview?.currency, locale)}</span></p>
            <p className="flex justify-between tabular-nums"><span>{t("tax")}</span><span>{formatMoney(preview?.taxTotal, preview?.currency, locale)}</span></p>
            <p className="flex justify-between tabular-nums"><span>{t("rounding")}</span><span>{formatMoney(preview?.roundingAdjustment, preview?.currency, locale)}</span></p>
            <p className="flex justify-between font-medium tabular-nums"><span>{t("grand")}</span><span>{formatMoney(preview?.grandTotal, preview?.currency, locale)}</span></p>
            {totals ? (
              <>
                <p className="flex justify-between tabular-nums"><span>{t("remaining")}</span><span>{formatMoney(totals.remaining, preview?.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("change")}</span><span>{formatMoney(totals.change, preview?.currency, locale)}</span></p>
              </>
            ) : null}
          </div>
          {payments.map((payment, index) => {
            // Blank tenders are not sent.
            // One blank tender stands for the whole bill.
            const path = payment.amount.trim() || payments.length === 1 ? `payments.${payments.slice(0, index).filter((p) => p.amount.trim()).length}` : null;
            return (
            <div key={index} className="grid gap-2">
              <NativeSelect aria-label={t("methodLabel")} className="min-h-11" value={payment.method} onChange={(e) => patchPay(setPayments, index, { method: e.target.value as Tender["method"] })}>
                {POS_PAYMENT_METHODS.map((method) => (
                  <option key={method} value={method}>{t(`method.${method}`)}</option>
                ))}
              </NativeSelect>
              <Input data-field={path ? `${path}.amount` : undefined} aria-label={t("amount")} value={payment.amount} inputMode="decimal" placeholder={t("amount")} className="min-h-11 tabular-nums" onChange={(e) => patchPay(setPayments, index, { amount: e.target.value })} />
              {payment.method === "cash" ? (
                <Input data-field={path ? `${path}.tendered` : undefined} aria-label={t("tendered")} value={payment.tendered} inputMode="decimal" placeholder={t("tendered")} className="min-h-11 tabular-nums" onChange={(e) => patchPay(setPayments, index, { tendered: e.target.value })} />
              ) : (
                <Input data-field={path ? `${path}.reference` : undefined} aria-label={t("reference")} value={payment.reference} placeholder={t("reference")} className="min-h-11" onChange={(e) => patchPay(setPayments, index, { reference: e.target.value })} />
              )}
              {payments.length > 1 ? (
                <Button type="button" variant="ghost" className="min-h-11" onClick={() => { setPayments((current) => current.filter((_, i) => i !== index)); checkoutFields.clear("payments"); }}>{tCommon("remove")}</Button>
              ) : null}
            </div>
            );
          })}
          <FormFieldError form={checkoutFields} name="payments" />
          <Button type="button" variant="outline" className="min-h-11 w-full" onClick={() => setPayments((current) => [...current, emptyTender("upi")])}>{t("addTender")}</Button>
          <div className="space-y-1.5">
            <Label htmlFor="pos-name">{t("customerName")}</Label>
            <Input id="pos-name" data-field="customer.name" name="customerName" className="min-h-11" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pos-phone">{t("customerPhone")}</Label>
            <Input id="pos-phone" data-field="customer.phone" name="customerPhone" className="min-h-11 tabular-nums" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pos-email">{t("customerEmail")}</Label>
            <Input id="pos-email" data-field="customer.email" name="customerEmail" type="email" className="min-h-11" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pos-supply">{t("placeOfSupply")}</Label>
            <Input id="pos-supply" data-field="placeOfSupply" value={placeOfSupply} onChange={(e) => setPlaceOfSupply(e.target.value)} readOnly={!canOverridePrice} className="min-h-11 font-mono uppercase" />
          </div>
          <Button id="pos-checkout" type="submit" className="relative z-[45] min-h-11 w-full" disabled={!session || sent.length === 0 || stale || scanning > 0 || (!preview && !refusal)}>{t("checkout")}</Button>
        </fieldset>
      </ErrorForm>

      {receipt ? (
        <section data-testid="pos-receipt" className={`space-y-3 rounded-md border p-4 ${layout === "thermal" ? "max-w-[80mm]" : ""}`}>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant={layout === "a4" ? "default" : "outline"} className="min-h-11" onClick={() => setLayout("a4")}>{t("printA4")}</Button>
            <Button type="button" variant={layout === "thermal" ? "default" : "outline"} className="min-h-11" onClick={() => setLayout("thermal")}>{t("printThermal")}</Button>
            <Button type="button" variant="outline" className="min-h-11" asChild>
              <a href={`/invoices/${receipt.invoiceId}/pdf?format=${layout}`} target="_blank" rel="noopener">{t("printPdf")}</a>
            </Button>
            <Button type="button" variant="outline" className="min-h-11" asChild>
              <a href={`https://wa.me/?text=${encodeURIComponent(shareText)}`} target="_blank" rel="noopener noreferrer">{t("shareWhatsapp")}</a>
            </Button>
            <Button type="button" variant="outline" className="min-h-11" asChild>
              <a href={`mailto:?subject=${encodeURIComponent(t("shareSubject", { number: receipt.invoiceNumber }))}&body=${encodeURIComponent(shareText)}`}>{t("shareEmail")}</a>
            </Button>
          </div>
          <h2 className="font-mono text-lg tabular-nums">{receipt.invoiceNumber}</h2>
          {receipt.replayed ? <p>{t("replayed")}</p> : null}
          <ul className="text-sm">
            {receipt.lines.map((line) => (
              <li key={line.productId} className="flex justify-between gap-2 tabular-nums">
                <span>{line.name}</span>
                <span>×{formatNumber(line.quantity, locale)}</span>
              </li>
            ))}
          </ul>
          <p className="flex justify-between font-medium tabular-nums"><span>{t("grand")}</span><span>{formatMoney(receipt.grandTotal, receipt.currency, locale)}</span></p>
          <p className="flex justify-between tabular-nums"><span>{t("change")}</span><span>{formatMoney(receipt.changeDue, receipt.currency, locale)}</span></p>
        </section>
      ) : null}
    </div>
  );
}

function RegisterForms({
  warehouses,
  register,
  onDone,
  onError,
}: {
  warehouses: WarehouseDTO[];
  register: PosRegisterDto | null;
  onDone: (notice: string) => void;
  onError: (result: ActionFailure) => void;
}) {
  const t = useTranslations("pos");
  const [pending, startTransition] = useTransition();
  const createFields = useFormErrors({ groupKey: "pos-register-create" });
  const editFields = useFormErrors({ groupKey: "pos-register-edit" });
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <ErrorForm form={createFields}
        className="space-y-2 rounded-md border p-3"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const fd = new FormData(form);
          const input = {
            warehouseId: String(fd.get("warehouseId") ?? ""),
            code: String(fd.get("code") ?? ""),
            name: String(fd.get("name") ?? ""),
          };
          if (!createFields.validate(posRegisterCreateSchema, input)) return;
          startTransition(async () => {
            const result = await createPosRegisterAction(input);
            if (!result.ok) {
              if (createFields.fail(result)) onError(result);
              return;
            }
            form.reset();
            createFields.saved();
            onDone(t("registerCreated"));
          });
        }}
      >
        <fieldset disabled={pending} className="space-y-2">
          <p className="text-sm font-medium">{t("createRegister")}</p>
          <NativeSelect name="warehouseId" aria-label={t("warehouse")} className="min-h-11" defaultValue={warehouses[0]?.id}>
            {warehouses.map((warehouse) => (
              <option key={warehouse.id} value={warehouse.id}>{warehouse.code}</option>
            ))}
          </NativeSelect>
          <Input name="code" aria-label={t("registerCode")} required className="min-h-11 font-mono uppercase" placeholder={t("registerCode")} />
          <Input name="name" aria-label={t("registerName")} required className="min-h-11" placeholder={t("registerName")} />
          <Button type="submit" className="min-h-11">{t("createRegister")}</Button>
        </fieldset>
      </ErrorForm>
      {register ? (
        <ErrorForm form={editFields}
          className="space-y-2 rounded-md border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            const input = {
              registerId: register.id,
              name: String(fd.get("name") ?? register.name),
              isActive: fd.get("isActive") === "on",
              expectedUpdatedAt: register.updatedAt,
            };
            if (!editFields.validate(posRegisterUpdateSchema, input)) return;
            startTransition(async () => {
              const result = await updatePosRegisterAction(input);
              if (!result.ok) {
                if (editFields.fail(result)) onError(result);
                return;
              }
              editFields.saved();
              onDone(t("saved"));
            });
          }}
        >
          <fieldset disabled={pending} className="space-y-2">
            <p className="text-sm font-medium">{t("editRegister")}</p>
            <Input name="name" defaultValue={register.name} aria-label={t("registerName")} className="min-h-11" />
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="isActive" defaultChecked={register.isActive} className="size-4" />
              {t("registerActive")}
            </label>
            <Button type="submit" variant="outline" className="min-h-11">{t("saveRegister")}</Button>
          </fieldset>
        </ErrorForm>
      ) : null}
    </div>
  );
}

function emptyTender(method: Tender["method"] = "cash"): Tender {
  return { method, amount: "", tendered: "", reference: "" };
}

const isSent = (line: CartLine) => !line.isTransportService || isCharged(line.unitPrice);

function documentLines<T>(lines: CartLine[], cartDiscount: string, allowOverride: boolean, minorUnits: number, tax: (choice: TaxChoice) => T) {
  const discounts = spreadCartDiscount(lines, allowOverride ? cartDiscount : "0", minorUnits);
  return lines.map((line, index) => ({
    productId: line.productId,
    quantity: line.quantity,
    unitPrice: (allowOverride || line.isService) && line.unitPrice ? line.unitPrice : undefined,
    discount: allowOverride ? discounts[index] : undefined,
    description: null,
    hsnSac: null,
    ...tax(line),
  }));
}

function splitView(grand: string, payments: Tender[]): { remaining: string; change: string } | null {
  if (!isPlainDecimal(grand)) return null;
  const amounts: bigint[] = [];
  for (const payment of payments) {
    if (!payment.amount) continue;
    if (!isPlainDecimal(payment.amount)) return null;
    amounts.push(parseUnits(payment.amount));
  }
  const remaining = parseUnits(grand) - sumUnits(amounts);
  const cash = payments.find((payment) => payment.method === "cash");
  let change = BigInt(0);
  if (cash && isPlainDecimal(cash.amount) && isPlainDecimal(cash.tendered) && parseUnits(cash.tendered) >= parseUnits(cash.amount)) {
    change = parseUnits(cash.tendered) - parseUnits(cash.amount);
  }
  return { remaining: formatUnits(remaining), change: formatUnits(change) };
}

function patchLine(setLines: React.Dispatch<React.SetStateAction<CartLine[]>>, productId: string, patch: Partial<CartLine>) {
  setLines((current) => current.map((line) => (line.productId === productId ? { ...line, ...patch } : line)));
}

function patchPay(setPayments: React.Dispatch<React.SetStateAction<Tender[]>>, index: number, patch: Partial<Tender>) {
  setPayments((current) => current.map((payment, i) => (i === index ? { ...payment, ...patch } : payment)));
}
