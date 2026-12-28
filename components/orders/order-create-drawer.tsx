"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import type { ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import { createOrderAction, previewDocumentAction, type PreviewDocumentResult } from "@/app/(dashboard)/orders/actions";
import { uploadOrderLabelAction } from "@/app/(dashboard)/logistics/label-actions";
import { buildLabelFormData, initialLabelDraft, OrderLabelCropFields, type LabelDraft } from "@/components/logistics/order-label-panel";
import { AddressFields, readAddress } from "@/components/commerce/address-fields";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { LineTax, LineTaxSelect, NO_TAX_CHOICE, SetUpRates, taxChoicePayload, taxChoicePreview, type TaxChoice } from "@/components/commerce/line-tax";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { clearAmount, isCharged, newTransport, TransportSection, useOwnTaxLabel, type TransportDraft } from "@/components/commerce/transport-charge";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { countsStock } from "@/lib/catalog/stock-counted";
import { formatMoney, formatNumber } from "@/lib/format";
import { formatUnits, isPlainDecimal, parseUnits } from "@/lib/money/decimal";
import type { B2bAccountDto } from "@/lib/orders/dto";
import { MANUAL_ORDER_CHANNELS, orderCreateSchema, PAYMENT_TYPES } from "@/lib/orders/schemas";
import type { TaxCodeTable } from "@/lib/tax/rates";
import { clientLabelFileError, storeKeyForUi } from "@/lib/logistics/crop-ui";
import type { StoreCropPrefView } from "@/lib/logistics/label-dto";
import type { TransportSettingsDTO } from "@/lib/tax/transport-schemas";

type DraftLine = {
  key: string;
  productId: string;
  sku: string;
  name: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  /** null: nothing is counted for this line (a service). */
  available: string | null;
  /** Only services have one. */
  serviceTaxMode: string | null;
} & TaxChoice;

type TaxOption = { id: string; name: string; countryCode: string; taxRegime: string; isDefault: boolean; taxCodes: TaxCodeTable };

/** A quantity still being typed is not priced yet. */
const VALID_QTY = /^(?!0+(\.0+)?$)\d{1,10}(\.\d{1,4})?$/;

export function OrderCreateDrawer({
  warehouses,
  accounts,
  taxProfiles,
  stores,
  transport: transportSettings,
  canSaveTaxOnItem,
  canDispatch,
  storeCropPrefs,
  presetAccountId,
  baseCurrency,
  onClose,
}: {
  warehouses: WarehouseDTO[];
  accounts: B2bAccountDto[];
  taxProfiles: TaxOption[];
  /** Active My stores. */
  stores: { id: string; name: string }[];
  transport: TransportSettingsDTO | null;
  canSaveTaxOnItem: boolean;
  canDispatch: boolean;
  storeCropPrefs: StoreCropPrefView[];
  presetAccountId: string | null;
  baseCurrency: string | null;
  onClose: () => void;
}) {
  const t = useTranslations("orders");
  const ownTaxLabel = useOwnTaxLabel();
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const idempotencyKey = useRef(newIdempotencyKey());
  const [pending, startTransition] = useTransition();
  const [previewing, startPreview] = useTransition();
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [transport, setTransport] = useState<TransportDraft>(() => newTransport(transportSettings));
  const [warehouseId, setWarehouseId] = useState(warehouses[0]?.id ?? "");
  const [channel, setChannel] = useState<(typeof MANUAL_ORDER_CHANNELS)[number]>(presetAccountId ? "b2b_wholesale" : "manual");
  const [accountId, setAccountId] = useState(presetAccountId ?? "");
  const [error, setError] = useState<string | null>(null);
  // Create is at the end of a long form and the message at its start, so bring the message into view.
  // Only for Create: the live preview also sets errors, and must never move the form while someone types.
  const fields = useFormErrors({
    groupKey: "order-create",
    labels: { lines: t("linesLabel"), slaDueAt: t("slaDue") },
    sentence: (field, code) =>
      field !== "storeOrderRef" ? null : t(code === "required" ? "storeRefRequired" : code === "duplicate" ? "storeRefTakenNow" : "storeRefInvalid"),
  });
  const errorRef = useRef<HTMLDivElement>(null);
  const [failedSubmits, setFailedSubmits] = useState(0);
  useEffect(() => {
    if (failedSubmits > 0) errorRef.current?.scrollIntoView({ block: "center" });
  }, [failedSubmits]);
  const [storeId, setStoreId] = useState("");
  const [storeRef, setStoreRef] = useState("");
  const prefFor = (nextStoreId: string, nextChannel: string) =>
    storeCropPrefs.find((pref) => pref.storeKey === storeKeyForUi({ channel: nextChannel, manualStoreId: nextStoreId || null })) ?? null;
  const [labelDraft, setLabelDraft] = useState<LabelDraft>(() => initialLabelDraft(presetAccountId ? "b2b_wholesale" : "manual", null));
  const [savedOrderId, setSavedOrderId] = useState<string | null>(null);
  const [labelError, setLabelError] = useState<string | null>(null);
  const tLabels = useTranslations("logistics.labels");
  useEffect(() => {
    setLabelDraft((current) => (current.file ? current : initialLabelDraft(channel, prefFor(storeId, channel))));
    // Store prefs arrive with the page; apply them until a file is chosen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeCropPrefs]);
  /** The order that already has this website number. */
  const [existing, setExisting] = useState<{ id: string; number: string } | null>(null);
  const [needsTaxRate, setNeedsTaxRate] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewDocumentResult | null>(null);
  const [paymentChoice, setPaymentChoice] = useState<(typeof PAYMENT_TYPES)[number] | null>(null);
  const [currency, setCurrency] = useState("");
  const [placeOfSupply, setPlaceOfSupply] = useState("");
  const [taxProfileId, setTaxProfileId] = useState("");
  const [reverseCharge, setReverseCharge] = useState(false);
  const previewSeq = useRef(0);
  const paymentType = paymentChoice ?? (channel === "b2b_wholesale" ? "credit" : "prepaid");
  const currencyCode = /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : "";

  // Creating an order needs orders.manage, the same two roles that may change a line's tax.
  const taxCodes = taxProfiles.find((p) => (taxProfileId ? p.id === taxProfileId : p.isDefault))?.taxCodes;
  const hasTransport = isCharged(transport.amount);
  /** Transport is the last line of the bill. */
  const transportPath = `lines.${lines.length}`;
  useClearOnRowChange(fields.clear, "lines", [...lines.map((line) => line.key), hasTransport ? "transport" : ""].join(" "));
  // Lines were added or removed since these figures: by position they would belong to others.
  const figures = preview?.lines.length === lines.length + (hasTransport ? 1 : 0) ? preview.lines : undefined;
  const documentCurrency = currencyCode || accounts.find((account) => account.id === accountId)?.currency || baseCurrency;

  // A price means nothing in another currency: drop them all when the document currency changes.
  // Blank re-resolves to the catalog price in base currency and must be typed otherwise.
  useEffect(() => {
    setLines((current) => current.map((line) => ({ ...line, unitPrice: "" })));
    setTransport(clearAmount);
  }, [documentCurrency]);

  useEffect(() => {
    const seq = ++previewSeq.current;
    const charged = isCharged(transport.amount);
    if (
      (lines.length === 0 && !charged) ||
      lines.some((line) => !VALID_QTY.test(line.quantity.trim())) ||
      (charged && (!transport.productId || !isPlainDecimal(transport.amount.trim())))
    ) {
      setPreview(null);
      return;
    }
    const timer = setTimeout(() => {
      startPreview(async () => {
        const result = await previewDocumentAction({
          surface: "order",
          registerId: null,
          currency: currencyCode || undefined,
          taxProfileId: taxProfileId || null,
          b2bAccountId: accountId || null,
          placeOfSupply: placeOfSupply || null,
          reverseCharge,
          lines: billLines(lines, transport, taxChoicePreview),
        });
        if (seq !== previewSeq.current) return;
        if (!result.ok) {
          setPreview(null);
          setError(message(result));
          setNeedsTaxRate(result.error === "tax_config");
          return;
        }
        setError(null);
        setExisting(null);
        setPreview(result.data);
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [lines, transport, accountId, currencyCode, placeOfSupply, taxProfileId, reverseCharge, message]);

  const transportTax = hasTransport ? figures?.[lines.length] : undefined;

  function addHit(hit: ProductSearchHit) {
    setLines((current) => {
      const existing = current.find((line) => line.productId === hit.id);
      if (existing) {
        return current.map((line) =>
          line.productId === hit.id ? { ...line, quantity: increment(line.quantity) } : line
        );
      }
      return [
        ...current,
        {
          key: hit.id,
          productId: hit.id,
          sku: hit.sku,
          name: hit.name,
          quantity: "1",
          // Catalog prices are in the base currency; a foreign-currency line is priced by hand.
          unitPrice: documentCurrency !== baseCurrency ? "" : (hit.sellingPrice ?? ""),
          discount: "0",
          available: countsStock(hit) ? hit.available : null,
          serviceTaxMode: hit.itemKind === "service" ? hit.serviceTaxMode : null,
          ...NO_TAX_CHOICE,
        },
      ];
    });
  }

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    if (lines.length === 0 && !hasTransport) {
      setError(t("lineRequired"));
      setFailedSubmits((n) => n + 1);
      setNeedsTaxRate(false);
      return;
    }
    setExisting(null);
    setNeedsTaxRate(false);
    setError(null);
    setNotice(null);
    const input = {
      channel,
      manualStoreId: storeId || null,
      storeOrderRef: storeId ? storeRef : null,
      warehouseId,
      b2bAccountId: accountId || null,
      paymentType,
      currency: currency || undefined,
      taxProfileId: taxProfileId || null,
      placeOfSupply: placeOfSupply || null,
      customer: {
        name: String(fd.get("customerName") ?? "") || null,
        phone: String(fd.get("customerPhone") ?? "") || null,
        email: String(fd.get("customerEmail") ?? "") || null,
        taxId: String(fd.get("customerTaxId") ?? "") || null,
      },
      billingAddress: readAddress(fd, "billingAddress"),
      shippingAddress: readAddress(fd, "shippingAddress"),
      slaDueAt: toOffset(String(fd.get("slaDueAt") ?? "")),
      reverseCharge,
      notes: String(fd.get("notes") ?? "") || null,
      confirm: fd.get("confirm") === "on",
      lines: billLines(lines, transport, taxChoicePayload),
      idempotencyKey: idempotencyKey.current,
    };
    if (hasTransport && !transport.productId) return fields.show({ [`${transportPath}.productId`]: "required" });
    if (!fields.validate(orderCreateSchema, input)) return;
    startTransition(async () => {
      let orderId = savedOrderId;
      if (!orderId) {
        const result = await createOrderAction(input);
        if (!result.ok) {
          setFailedSubmits((n) => n + 1);
          setNeedsTaxRate(result.error === "tax_config");
          if (result.existingOrder) {
            setExisting(result.existingOrder);
            setError(t("storeRefTaken", { number: result.existingOrder.number }));
            return;
          }
          // Without a link (the other order was cancelled or removed meanwhile) the number field says it.
          setError(fields.report(result));
          return;
        }
        orderId = result.data.orderId;
        setSavedOrderId(orderId);
        fields.saved();
        setNotice(result.data.replayed ? t("replayed") : result.data.stockShort ? t("createdShort") : t("created"));
        idempotencyKey.current = newIdempotencyKey();
      }
      if (canDispatch && labelDraft.file) {
        const fileError = clientLabelFileError(labelDraft.file);
        if (fileError) {
          setLabelError(tLabels(`error.${fileError}`));
          return;
        }
        const uploaded = await uploadOrderLabelAction(buildLabelFormData(orderId, labelDraft));
        if (!uploaded.ok) {
          setLabelError(message(uploaded));
          return;
        }
        setLabelError(null);
      }
      router.push(`/orders?orderId=${orderId}`);
      router.refresh();
    });
  }

  function retryLabelUpload() {
    if (!savedOrderId || !labelDraft.file || pending) return;
    const fileError = clientLabelFileError(labelDraft.file);
    if (fileError) {
      setLabelError(tLabels(`error.${fileError}`));
      return;
    }
    setLabelError(null);
    startTransition(async () => {
      const uploaded = await uploadOrderLabelAction(buildLabelFormData(savedOrderId, labelDraft));
      if (!uploaded.ok) {
        setLabelError(message(uploaded));
        return;
      }
      router.push(`/orders?orderId=${savedOrderId}`);
      router.refresh();
    });
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-8">
          <SheetTitle>{t("createTitle")}</SheetTitle>
          <SheetDescription>{t("createHint")}</SheetDescription>
        </SheetHeader>
        <ErrorForm form={fields} onSubmit={onSubmit} className="mt-4 space-y-4" noValidate>
          <fieldset disabled={pending} className="space-y-4">
            {error ? (
              <div ref={errorRef}>
                <Alert variant="destructive">
                  {error}
                  {existing ? (
                    <Link href={`/orders?orderId=${existing.id}`} target="_blank" rel="noopener noreferrer" className="ml-1 inline-flex min-h-11 items-center underline underline-offset-4">
                      {t("openExistingOrder", { number: existing.number })}
                    </Link>
                  ) : null}
                  {needsTaxRate ? (
                    // New tab: the order being typed stays open.
                    <Link href="/settings/tax" target="_blank" rel="noopener noreferrer" className="ml-1 inline-flex min-h-11 items-center underline underline-offset-4">
                      {t("openTaxRates")}
                    </Link>
                  ) : null}
                </Alert>
              </div>
            ) : null}
            {notice ? <Alert variant="success">{notice}</Alert> : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ord-channel">{t("channel")}</Label>
                <NativeSelect id="ord-channel" data-field="channel" className="min-h-11" value={channel} onChange={(e) => {
                  const next = e.target.value as typeof channel;
                  setChannel(next);
                  setLabelDraft(initialLabelDraft(next, prefFor(storeId, next)));
                }}>
                  {MANUAL_ORDER_CHANNELS.map((item) => (
                    <option key={item} value={item}>{t(`channelOption.${item}`)}</option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ord-wh">{t("warehouse")}</Label>
                <NativeSelect id="ord-wh" data-field="warehouseId" className="min-h-11" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} required>
                  {warehouses.map((warehouse) => (
                    <option key={warehouse.id} value={warehouse.id}>{warehouse.code} — {warehouse.name}</option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ord-pay">{t("paymentType")}</Label>
                <NativeSelect id="ord-pay" data-field="paymentType" className="min-h-11" value={paymentType} onChange={(e) => setPaymentChoice(e.target.value as typeof paymentType)}>
                  {PAYMENT_TYPES.map((item) => (
                    <option key={item} value={item}>{t(`pay.${item}`)}</option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ord-account">{t("account")}</Label>
                <NativeSelect id="ord-account" data-field="b2bAccountId" className="min-h-11" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                  <option value="">{t("noAccount")}</option>
                  {accounts.map((account) => (
                    <option key={account.id} value={account.id}>{account.name}</option>
                  ))}
                </NativeSelect>
              </div>
              {stores.length > 0 ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="ord-store">{t("soldOn")}</Label>
                    <NativeSelect id="ord-store" data-field="manualStoreId" className="min-h-11" value={storeId} onChange={(e) => {
                      const next = e.target.value;
                      setStoreId(next);
                      setExisting(null);
                      setLabelDraft(initialLabelDraft(channel, prefFor(next, channel)));
                    }}>
                      <option value="">{t("noStore")}</option>
                      {stores.map((store) => (
                        <option key={store.id} value={store.id}>{store.name}</option>
                      ))}
                    </NativeSelect>
                  </div>
                  {storeId ? (
                    <div className="space-y-1.5">
                      <Label htmlFor="ord-store-ref">{t("storeRef")}</Label>
                      <Input id="ord-store-ref" data-field="storeOrderRef" value={storeRef} onChange={(e) => setStoreRef(e.target.value)} required maxLength={120} className="min-h-11 font-mono tabular-nums" autoComplete="off" />
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
            <SkuCombobox label={t("addSku")} warehouseId={warehouseId} onPick={addHit} />
            <ul className="divide-y rounded-md border text-sm">
              {lines.map((line, index) => {
                const tax = figures?.[index];
                return (
                  <li key={line.key} className="space-y-2 px-3 py-2">
                    <div className="flex items-center justify-between gap-2">
                      <span><span className="font-mono tabular-nums">{line.sku}</span> · {line.name}</span>
                      {line.available !== null ? <span className="tabular-nums text-muted-foreground">{t("available")} {formatNumber(line.available, locale)}</span> : null}
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <div className="space-y-1"><Input data-field={`lines.${index}.quantity`} aria-label={t("qty")} value={line.quantity} inputMode="decimal" className="min-h-11 tabular-nums" onChange={(e) => update(setLines, line.key, { quantity: e.target.value })} /></div>
                      <div className="space-y-1"><Input data-field={`lines.${index}.unitPrice`} aria-label={t("unitPrice")} value={line.unitPrice} inputMode="decimal" className="min-h-11 tabular-nums" onChange={(e) => update(setLines, line.key, { unitPrice: e.target.value })} /></div>
                      <div className="space-y-1"><Input data-field={`lines.${index}.discount`} aria-label={t("discount")} value={line.discount} inputMode="decimal" className="min-h-11 tabular-nums" onChange={(e) => update(setLines, line.key, { discount: e.target.value })} /></div>
                    </div>
                    {tax ? <LineTax code={tax.taxCode} rate={tax.taxRate} fallback={tax.taxFallback} /> : null}
                    <LineTaxSelect
                      id={`ord-tax-${line.key}`}
                      name={line.name}
                      field={`lines.${index}`}
                      table={taxCodes}
                      value={line}
                      ownLabel={ownTaxLabel(line.serviceTaxMode)}
                      canSaveOnItem={canSaveTaxOnItem && line.serviceTaxMode !== "same_as_goods"}
                      onChange={({ taxCode, taxReason, saveTaxOnItem }) => update(setLines, line.key, { taxCode, taxReason, saveTaxOnItem })}
                    />
                    <Button type="button" variant="outline" className="min-h-11" onClick={() => { setLines((current) => current.filter((item) => item.key !== line.key)); fields.clear("lines"); }}>
                      {tCommon("remove")}
                    </Button>
                  </li>
                );
              })}
              {lines.length === 0 && !hasTransport ? <li className="px-3 py-4 text-muted-foreground">{t("emptyCart")}</li> : null}
            </ul>
            <SetUpRates table={taxCodes} />
            <TransportSection
              id="ord-transport"
              settings={transportSettings}
              canSetUp
              names={hasTransport ? { productId: `${transportPath}.productId`, amount: `${transportPath}.unitPrice`, tax: transportPath } : {}}
              value={transport}
              onChange={setTransport}
              tax={transportTax ? { code: transportTax.taxCode, rate: transportTax.taxRate, fallback: transportTax.taxFallback } : null}
              table={taxCodes}
              canOverrideTax
              canSaveOnItem={canSaveTaxOnItem}
            />
            {preview ? (
              <div className="space-y-1 rounded-md border p-3 text-sm" aria-live="polite">
                <p className="flex justify-between tabular-nums"><span>{t("subtotal")}</span><span>{formatMoney(preview.subtotal, preview.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("tax")}</span><span>{formatMoney(preview.taxTotal, preview.currency, locale)}</span></p>
                <p className="flex justify-between font-medium tabular-nums"><span>{t("grandTotal")}</span><span>{formatMoney(preview.grandTotal, preview.currency, locale)}</span></p>
                {previewing ? <p className="text-xs text-muted-foreground">{tCommon("loading")}</p> : null}
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="cust-name">{t("customerName")}</Label>
                <Input id="cust-name" data-field="customer.name" name="customerName" className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cust-phone">{t("customerPhone")}</Label>
                <Input id="cust-phone" data-field="customer.phone" name="customerPhone" className="min-h-11 tabular-nums" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cust-email">{t("customerEmail")}</Label>
                <Input id="cust-email" data-field="customer.email" name="customerEmail" type="email" className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cust-tax">{t("customerTaxId")}</Label>
                <Input id="cust-tax" data-field="customer.taxId" name="customerTaxId" className="min-h-11 font-mono" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ord-currency">{t("currency")}</Label>
                <Input id="ord-currency" data-field="currency" value={currency} onChange={(e) => setCurrency(e.target.value)} maxLength={3} className="min-h-11 font-mono uppercase" placeholder={t("currencyHint")} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ord-pos">{t("placeOfSupply")}</Label>
                <Input id="ord-pos" data-field="placeOfSupply" value={placeOfSupply} onChange={(e) => setPlaceOfSupply(e.target.value)} className="min-h-11 font-mono uppercase" />
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="ord-tax">{t("taxProfile")}</Label>
                <NativeSelect id="ord-tax" data-field="taxProfileId" className="min-h-11" value={taxProfileId} onChange={(e) => {
                  setTaxProfileId(e.target.value);
                  // Codes belong to one tax profile.
                  setLines((current) => current.map((line) => ({ ...line, ...NO_TAX_CHOICE })));
                  setTransport((current) => ({ ...current, ...NO_TAX_CHOICE }));
                }}>
                  <option value="">{t("taxProfileDefault")}</option>
                  {taxProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>{profile.name}</option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="ord-sla">{t("slaDue")}</Label>
                <Input id="ord-sla" name="slaDueAt" type="datetime-local" className="min-h-11 tabular-nums" />
              </div>
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={reverseCharge} onChange={(e) => setReverseCharge(e.target.checked)} className="size-4" />
              {t("reverseCharge")}
            </label>
            <AddressFields prefix="billingAddress" legend={t("billingAddress")} />
            <AddressFields prefix="shippingAddress" legend={t("shippingAddress")} />
            <div className="space-y-1.5">
              <Label htmlFor="ord-notes">{t("notes")}</Label>
              <Textarea id="ord-notes" name="notes" />
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="confirm" className="size-4" />
              {t("confirmNow")}
            </label>
            {canDispatch ? (
              <section aria-labelledby="ord-label" className="space-y-3 rounded-md border p-3">
                <h3 id="ord-label" className="text-sm font-medium">{tLabels("optionalUpload")}</h3>
                <OrderLabelCropFields draft={labelDraft} onChange={setLabelDraft} />
                {labelError ? (
                  <Alert variant="destructive" className="space-y-2">
                    <p>{tLabels("uploadFailedKeepOrder")}</p>
                    <p>{labelError}</p>
                    {savedOrderId ? (
                      <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => retryLabelUpload()}>
                        {pending ? tCommon("saving") : tLabels("retryUpload")}
                      </Button>
                    ) : null}
                  </Alert>
                ) : null}
              </section>
            ) : null}
            <Button type="submit" className="min-h-11 w-full" disabled={pending || Boolean(savedOrderId) || (lines.length === 0 && !hasTransport)}>
              {pending ? tCommon("saving") : t("submitOrder")}
            </Button>
          </fieldset>
        </ErrorForm>
      </SheetContent>
    </Sheet>
  );
}

/** The lines as sent: transport last, and only when something is charged for it. */
function billLines<T>(lines: readonly DraftLine[], transport: TransportDraft, tax: (choice: TaxChoice) => T) {
  const base = { description: null, hsnSac: null };
  return [
    ...lines.map((line) => ({
      ...base,
      productId: line.productId,
      quantity: line.quantity,
      unitPrice: line.unitPrice || undefined,
      discount: line.discount || undefined,
      ...tax(line),
    })),
    ...(isCharged(transport.amount)
      ? [{ ...base, productId: transport.productId, quantity: "1", unitPrice: transport.amount.trim(), discount: undefined, ...tax(transport) }]
      : []),
  ];
}

function increment(quantity: string): string {
  if (!isPlainDecimal(quantity)) return "1";
  return formatUnits(parseUnits(quantity) + parseUnits("1"));
}

function toOffset(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function update(setLines: React.Dispatch<React.SetStateAction<DraftLine[]>>, key: string, patch: Partial<DraftLine>) {
  setLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));
}
