"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import type { ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import {
  convertQuotationAction,
  decideQuotationMarginAction,
  previewQuotationAction,
  saveQuotationAction,
  sendQuotationAction,
  simulateBuyerResponseAction,
  transitionQuotationAction,
} from "@/app/(dashboard)/quotations/actions";
import { AddressFields, readAddress } from "@/components/commerce/address-fields";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { QuoteDetail, QuotePreview } from "@/lib/crm/dto";
import { QUOTE_CONVERT_TARGETS } from "@/lib/crm/schemas";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import type { AddressDto, B2bAccountDto } from "@/lib/orders/dto";
import type { WarehouseDTO } from "@/lib/catalog/dto";

type DraftLine = {
  key: string;
  productId: string | null;
  sku: string | null;
  description: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  available: string | null;
  uom: string;
};

type LeadOption = { id: string; title: string; companyName: string | null; priceListId: string | null };
type TaxOption = { id: string; name: string };
type ListOption = { id: string; name: string; currency: string };
type Assignee = { userId: string; name: string };

const emptyAddress: AddressDto = { line1: null, line2: null, city: null, region: null, postalCode: null, countryCode: null };

function linesFrom(quote: QuoteDetail | null): DraftLine[] {
  if (!quote) return [];
  return quote.lines.map((line) => ({
    key: line.id,
    productId: line.productId,
    sku: line.sku,
    description: line.description,
    quantity: line.quantity,
    unitPrice: line.unitPrice,
    discount: /^0+(\.0+)?$/.test(line.discount) ? "" : line.discount,
    available: null,
    uom: line.uom,
  }));
}

function qtyOk(value: string): boolean {
  return /^\d{1,10}(\.\d{1,4})?$/.test(value) && !/^0+(\.0+)?$/.test(value);
}

export function QuotationDrawer({
  quote,
  preset,
  leads,
  accounts,
  priceLists,
  warehouses,
  taxProfiles,
  assignees,
  baseCurrency,
  timeZone,
  sandbox,
  canManage,
  canApprove,
  canConvert,
  canAssign,
  issuedLink,
  onIssued,
  onBanner,
  onClose,
  historySlot,
}: {
  quote: QuoteDetail | null;
  preset: { leadId?: string; accountId?: string; dealId?: string } | null;
  leads: LeadOption[];
  accounts: B2bAccountDto[];
  priceLists: ListOption[];
  warehouses: WarehouseDTO[];
  taxProfiles: TaxOption[];
  assignees: Assignee[];
  baseCurrency: string | null;
  timeZone: string;
  sandbox: boolean;
  canManage: boolean;
  canApprove: boolean;
  canConvert: boolean;
  canAssign: boolean;
  issuedLink: string | null;
  onIssued: (path: string) => void;
  onBanner: (message: string) => void;
  onClose: () => void;
  historySlot: React.ReactNode;
}) {
  const t = useTranslations("quotations");
  const tCrm = useTranslations("crm");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const presetAccount = accounts.find((account) => account.id === preset?.accountId);
  const presetLead = leads.find((lead) => lead.id === preset?.leadId);
  const [lines, setLines] = useState<DraftLine[]>(() => linesFrom(quote));
  const [leadId, setLeadId] = useState(quote?.leadId ?? preset?.leadId ?? "");
  const [accountId, setAccountId] = useState(quote?.b2bAccountId ?? preset?.accountId ?? "");
  const [dealId] = useState(quote?.dealId ?? preset?.dealId ?? "");
  const [warehouseId, setWarehouseId] = useState(quote?.warehouseId ?? warehouses[0]?.id ?? "");
  const [currency, setCurrency] = useState(quote?.currency ?? presetAccount?.currency ?? "");
  const [priceListId, setPriceListId] = useState(quote?.priceListId ?? presetAccount?.priceListId ?? presetLead?.priceListId ?? "");
  const [taxProfileId, setTaxProfileId] = useState(quote?.taxProfileId ?? "");
  const [placeOfSupply, setPlaceOfSupply] = useState(quote?.placeOfSupply ?? "");
  const [reverseCharge, setReverseCharge] = useState(quote?.reverseCharge ?? false);
  const [buyerName, setBuyerName] = useState(quote?.buyer.name ?? presetAccount?.name ?? presetLead?.companyName ?? presetLead?.title ?? "");
  const [buyerPhone, setBuyerPhone] = useState(quote?.buyer.phone ?? presetAccount?.phone ?? "");
  const [buyerEmail, setBuyerEmail] = useState(quote?.buyer.email ?? presetAccount?.email ?? "");
  const [buyerTaxId, setBuyerTaxId] = useState(quote?.buyer.taxId ?? presetAccount?.taxId ?? "");
  const [billing, setBilling] = useState<AddressDto>(quote?.billingAddress ?? presetAccount?.billingAddress ?? emptyAddress);
  const [shipping, setShipping] = useState<AddressDto>(quote?.shippingAddress ?? presetAccount?.shippingAddress ?? emptyAddress);
  const [addressKey, setAddressKey] = useState("init");
  const [addressTick, setAddressTick] = useState(0);
  const [discountType, setDiscountType] = useState<"" | "percent" | "amount">("");
  const [discountValue, setDiscountValue] = useState("");
  const [showMrp, setShowMrp] = useState(quote?.showMrp ?? true);
  const [showImages, setShowImages] = useState(quote?.showImages ?? false);
  const [reserveOnAccept, setReserveOnAccept] = useState(quote?.reserveOnAccept ?? false);
  const [assignee, setAssignee] = useState(quote?.assignedUserId ?? "");
  const [preview, setPreview] = useState<QuotePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [, startPreview] = useTransition();
  const [convertOpen, setConvertOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [acceptName, setAcceptName] = useState("");
  const [changeSummary, setChangeSummary] = useState("");
  const idempotencyKey = useRef(newIdempotencyKey());
  const convertKey = useRef(newIdempotencyKey());
  const formRef = useRef<HTMLFormElement>(null);
  const previewSeq = useRef(0);
  const currencyRef = useRef<string | null>(null);

  const currencyCode = /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : "";
  const account = accounts.find((item) => item.id === accountId);
  const documentCurrency = currencyCode || account?.currency || baseCurrency || "";
  const locked = !canManage || quote?.status === "converted" || quote?.status === "cancelled";
  const needsRevise = quote != null && ["sent", "revision_requested", "accepted"].includes(quote.status);

  useEffect(() => {
    if (currencyRef.current === null) {
      currencyRef.current = documentCurrency;
      return;
    }
    if (currencyRef.current !== documentCurrency) {
      currencyRef.current = documentCurrency;
      setLines((current) => current.map((line) => ({ ...line, unitPrice: "" })));
    }
  }, [documentCurrency]);

  function fail(result: ActionFailure) {
    const extra = Object.values(result.fieldErrors ?? {})
      .flat()
      .filter((code): code is string => Boolean(code))
      .map((code) => {
        switch (code) {
          case "required":
            return tCrm("validationRequired");
          case "invalid_phone":
            return tCrm("validationPhone");
          case "invalid_currency":
            return tCrm("validationCurrency");
          case "discount_exceeds":
            return tCrm("validationDiscount");
          default:
            return code;
        }
      })
      .join(" ");
    setError(extra || message(result));
    reportError(result);
  }

  function addresses() {
    const form = formRef.current;
    if (!form) return { billingAddress: billing, shippingAddress: shipping };
    const fd = new FormData(form);
    return { billingAddress: readAddress(fd, "billing"), shippingAddress: readAddress(fd, "shipping") };
  }

  function payload() {
    const addr = addresses();
    return {
      dealId: dealId || null,
      leadId: leadId || null,
      contactId: quote?.contactId ?? null,
      b2bAccountId: accountId || null,
      priceListId: priceListId || null,
      warehouseId: warehouseId || null,
      assignedUserId: canAssign ? assignee || null : null,
      currency: currency.trim() ? currency.trim().toUpperCase() : undefined,
      taxProfileId: taxProfileId || null,
      placeOfSupply: placeOfSupply.trim() ? placeOfSupply.trim().toUpperCase() : null,
      reverseCharge,
      buyer: {
        name: buyerName.trim() || null,
        phone: buyerPhone.trim() || null,
        email: buyerEmail.trim() || null,
        taxId: buyerTaxId.trim() || null,
      },
      billingAddress: addr.billingAddress,
      shippingAddress: addr.shippingAddress,
      discount: discountType && discountValue.trim() ? { type: discountType, value: discountValue.trim() } : undefined,
      expiresAt: null,
      buyerNotes: String(new FormData(formRef.current ?? undefined).get("buyerNotes") ?? "") || null,
      internalNotes: String(new FormData(formRef.current ?? undefined).get("internalNotes") ?? "") || null,
      terms: String(new FormData(formRef.current ?? undefined).get("terms") ?? "") || null,
      showImages,
      showMrp,
      reserveOnAccept,
      lines: lines.map((line) => ({
        productId: line.productId,
        description: line.description.trim() || null,
        quantity: line.quantity,
        ...(line.unitPrice.trim() ? { unitPrice: line.unitPrice.trim() } : {}),
        ...(line.discount.trim() && !/^0+(\.0+)?$/.test(line.discount.trim()) ? { discount: line.discount.trim() } : {}),
        uom: line.uom || undefined,
      })),
    };
  }

  const previewKey = JSON.stringify({
    lines,
    currency,
    warehouseId,
    accountId,
    leadId,
    dealId,
    priceListId,
    taxProfileId,
    placeOfSupply,
    reverseCharge,
    discountType,
    discountValue,
    addressTick,
    buyerName,
    buyerPhone,
    buyerEmail,
    buyerTaxId,
    showMrp,
    showImages,
  });

  useEffect(() => {
    if (lines.length === 0 || lines.some((line) => !qtyOk(line.quantity) || (!line.productId && !line.unitPrice.trim()))) {
      setPreview(null);
      return;
    }
    const seq = ++previewSeq.current;
    const timer = setTimeout(() => {
      startPreview(async () => {
        const result = await previewQuotationAction(payload());
        if (seq !== previewSeq.current) return;
        if (!result.ok) {
          setError(message(result));
          return;
        }
        setError(null);
        setPreview(result.data);
      });
    }, 300);
    return () => clearTimeout(timer);
    // payload() reads the latest form fields; previewKey is the dependency that changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey]);

  function chooseAccount(id: string) {
    setAccountId(id);
    const next = accounts.find((item) => item.id === id);
    if (!next) return;
    setBuyerName(next.name);
    setBuyerPhone(next.phone ?? "");
    setBuyerEmail(next.email ?? "");
    setBuyerTaxId(next.taxId ?? "");
    setBilling(next.billingAddress);
    setShipping(next.shippingAddress);
    setAddressKey(next.id);
    if (next.currency) setCurrency(next.currency);
    if (next.priceListId) setPriceListId(next.priceListId);
  }

  function addProduct(hit: ProductSearchHit) {
    setLines((current) => [
      ...current,
      {
        key: crypto.randomUUID(),
        productId: hit.id,
        sku: hit.sku,
        description: hit.name,
        quantity: "1",
        unitPrice: "",
        discount: "",
        available: hit.available,
        uom: hit.uom || "ea",
      },
    ]);
  }

  const liveMargin = preview?.margin ?? null;
  const savedStaff = quote?.view === "staff" ? quote : null;

  async function afterSave(quotationId: string, text: string) {
    idempotencyKey.current = newIdempotencyKey();
    onBanner(text);
    router.push(`/quotations?quotationId=${quotationId}`, { scroll: false });
    router.refresh();
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <SheetHeader className="shrink-0 border-b px-6 py-4 pr-14">
          <SheetTitle className="font-mono tabular-nums">
            {quote ? t("builderEdit", { number: quote.quoteNumber }) : t("builderNew")}
          </SheetTitle>
          <SheetDescription>
            {quote ? (
              <span className="inline-flex flex-wrap items-center gap-2">
                <span className="tabular-nums">{t("revision", { revision: quote.revision })}</span>
                {quote.requiresMarginApproval ? <StatusBadge tone="warning">{t("pendingApproval")}</StatusBadge> : null}
              </span>
            ) : (
              t("subtitle")
            )}
          </SheetDescription>
        </SheetHeader>
        <form ref={formRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4" onSubmit={(event) => event.preventDefault()}>
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {locked ? <Alert>{canManage ? t("readOnly") : t("viewer")}</Alert> : null}
          {quote?.buyerMessage ? (
            <Alert>
              {t("buyerMessage")}: {quote.buyerMessage}
            </Alert>
          ) : null}
          {liveMargin?.status === "below_floor" ? (
            <Alert variant="destructive">{t("belowFloor", { margin: liveMargin.marginPct ?? "—", min: liveMargin.minMarginPct })}</Alert>
          ) : null}
          {preview?.priceListIgnored === "currency" ? <Alert>{t("priceIgnoredCurrency")}</Alert> : null}
          {preview?.priceListIgnored === "inactive" ? <Alert>{t("priceIgnoredInactive")}</Alert> : null}
          {preview?.priceListIgnored === "feature_disabled" ? <Alert>{t("priceIgnoredFeature")}</Alert> : null}
          <fieldset className="space-y-4" disabled={pending || locked}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="q-lead">{t("lead")}</Label>
                <NativeSelect
                  id="q-lead"
                  className="min-h-11"
                  value={leadId}
                  onChange={(event) => {
                    const id = event.target.value;
                    setLeadId(id);
                    const lead = leads.find((item) => item.id === id);
                    if (!lead) return;
                    setBuyerName(lead.companyName || lead.title);
                    if (lead.priceListId) setPriceListId(lead.priceListId);
                  }}
                >
                  <option value="">{t("none")}</option>
                  {leads.map((lead) => (
                    <option key={lead.id} value={lead.id}>
                      {lead.title}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-account">{t("account")}</Label>
                <NativeSelect id="q-account" className="min-h-11" value={accountId} onChange={(event) => chooseAccount(event.target.value)}>
                  <option value="">{t("none")}</option>
                  {accounts.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-warehouse">{t("warehouse")}</Label>
                <NativeSelect id="q-warehouse" className="min-h-11" value={warehouseId} onChange={(event) => setWarehouseId(event.target.value)}>
                  <option value="">{t("none")}</option>
                  {warehouses.map((warehouse) => (
                    <option key={warehouse.id} value={warehouse.id}>
                      {warehouse.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-currency">{t("currency")}</Label>
                <Input id="q-currency" value={currency} maxLength={3} placeholder={t("currencyHint")} onChange={(event) => setCurrency(event.target.value)} className="min-h-11 font-mono uppercase tabular-nums" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-list">{t("priceList")}</Label>
                <NativeSelect id="q-list" className="min-h-11" value={priceListId} onChange={(event) => setPriceListId(event.target.value)}>
                  <option value="">{t("none")}</option>
                  {priceLists.map((list) => (
                    <option key={list.id} value={list.id}>
                      {list.name} ({list.currency})
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-tax">{t("taxProfile")}</Label>
                <NativeSelect id="q-tax" className="min-h-11" value={taxProfileId} onChange={(event) => setTaxProfileId(event.target.value)}>
                  <option value="">{t("none")}</option>
                  {taxProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="q-buyer">{t("buyerName")}</Label>
                <Input id="q-buyer" value={buyerName} maxLength={200} onChange={(event) => setBuyerName(event.target.value)} className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-phone">{t("buyerPhone")}</Label>
                <Input id="q-phone" value={buyerPhone} maxLength={24} onChange={(event) => setBuyerPhone(event.target.value)} className="min-h-11 tabular-nums" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-email">{t("buyerEmail")}</Label>
                <Input id="q-email" type="email" value={buyerEmail} maxLength={254} onChange={(event) => setBuyerEmail(event.target.value)} className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-taxid">{t("buyerTaxId")}</Label>
                <Input id="q-taxid" value={buyerTaxId} maxLength={32} onChange={(event) => setBuyerTaxId(event.target.value)} className="min-h-11 font-mono uppercase tabular-nums" />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="q-pos">{t("placeOfSupply")}</Label>
              <Input id="q-pos" value={placeOfSupply} maxLength={10} onChange={(event) => setPlaceOfSupply(event.target.value)} className="min-h-11 font-mono uppercase" />
            </div>
            <div key={addressKey} className="grid gap-3 lg:grid-cols-2" onChange={() => setAddressTick((value) => value + 1)}>
              <AddressFields prefix="billing" legend={t("billing")} defaults={billing} />
              <AddressFields prefix="shipping" legend={t("shipping")} defaults={shipping} />
            </div>
            {!locked ? (
              <div className="space-y-2">
                <SkuCombobox label={t("addProduct")} warehouseId={warehouseId || null} stockLabel={t("available")} onPick={addProduct} />
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 cursor-pointer"
                  onClick={() =>
                    setLines((current) => [
                      ...current,
                      { key: crypto.randomUUID(), productId: null, sku: null, description: "", quantity: "1", unitPrice: "", discount: "", available: null, uom: "ea" },
                    ])
                  }
                >
                  {t("customLine")}
                </Button>
              </div>
            ) : null}
            <ul className="space-y-3">
              {lines.map((line, index) => {
                const resolved = preview?.lines[index];
                const savedLine = savedStaff && lines.length === savedStaff.lines.length ? savedStaff.lines[index] : undefined;
                const cost = liveMargin ? (liveMargin.lines[index] ?? null) : savedLine ? { costPrice: savedLine.costPrice, marginPct: savedLine.marginPct } : null;
                return (
                  <li key={line.key} className="space-y-2 rounded-md border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm">
                        {line.sku ? <span className="font-mono tabular-nums">{line.sku}</span> : null}
                        {line.sku ? " · " : null}
                        {line.description}
                      </p>
                      {line.available != null ? (
                        <StatusBadge tone={Number(line.available) > 0 ? "success" : "warning"}>
                          {t("available")} <span className="tabular-nums">{formatNumber(line.available, locale)}</span>
                        </StatusBadge>
                      ) : null}
                    </div>
                    {!line.productId ? (
                      <div className="space-y-1.5">
                        <Label htmlFor={`desc-${line.key}`}>{t("description")}</Label>
                        <Input id={`desc-${line.key}`} value={line.description} maxLength={300} className="min-h-11" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, description: event.target.value } : item)))} />
                      </div>
                    ) : null}
                    <div className="grid gap-2 sm:grid-cols-3">
                      <div className="space-y-1.5">
                        <Label htmlFor={`qty-${line.key}`}>{t("qty")}</Label>
                        <Input id={`qty-${line.key}`} inputMode="decimal" value={line.quantity} className="min-h-11 tabular-nums" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, quantity: event.target.value } : item)))} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`price-${line.key}`}>{t("unitPrice")}</Label>
                        <Input id={`price-${line.key}`} inputMode="decimal" value={line.unitPrice} placeholder={resolved ? formatMoney(resolved.unitPrice, preview?.currency, locale) : undefined} className="min-h-11 tabular-nums" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, unitPrice: event.target.value } : item)))} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`disc-${line.key}`}>{t("discount")}</Label>
                        <Input id={`disc-${line.key}`} inputMode="decimal" value={line.discount} className="min-h-11 tabular-nums" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, discount: event.target.value } : item)))} />
                      </div>
                    </div>
                    {resolved ? (
                      <p className="text-sm tabular-nums text-muted-foreground">
                        {t("resolved")}: {formatMoney(resolved.unitPrice, preview?.currency, locale)} · {formatMoney(resolved.lineTotal, preview?.currency, locale)}
                      </p>
                    ) : null}
                    {cost ? (
                      <p className="text-sm tabular-nums">
                        {t("cost")}: {formatMoney(cost.costPrice, preview?.baseCurrency ?? savedStaff?.baseCurrency ?? baseCurrency, locale)} · {t("margin")}: {cost.marginPct ? `${formatNumber(cost.marginPct, locale)}%` : "—"}
                      </p>
                    ) : null}
                    {!locked ? (
                      <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => setLines((current) => current.filter((item) => item.key !== line.key))}>
                        {t("removeLine")}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {lines.length === 0 ? <p className="text-sm text-muted-foreground">{t("noLines")}</p> : null}
            {liveMargin || savedStaff ? <p className="text-xs text-muted-foreground">{t("costCaption")}</p> : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="q-discount">{t("headerDiscount")}</Label>
                <NativeSelect id="q-discount" className="min-h-11" value={discountType} onChange={(event) => setDiscountType(event.target.value as "" | "percent" | "amount")}>
                  <option value="">{t("discountNone")}</option>
                  <option value="percent">{t("discountPercent")}</option>
                  <option value="amount">{t("discountAmount")}</option>
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-discount-value">{t("discount")}</Label>
                <Input id="q-discount-value" inputMode="decimal" value={discountValue} onChange={(event) => setDiscountValue(event.target.value)} className="min-h-11 tabular-nums" />
              </div>
            </div>
            {preview ? (
              <div className="space-y-1 rounded-md border p-3 text-sm">
                <p className="flex justify-between tabular-nums"><span>{t("subtotal")}</span><span>{formatMoney(preview.subtotal, preview.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("discount")}</span><span>{formatMoney(preview.discountTotal, preview.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("tax")}</span><span>{formatMoney(preview.taxTotal, preview.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("rounding")}</span><span>{formatMoney(preview.roundingAdjustment, preview.currency, locale)}</span></p>
                <p className="flex justify-between font-medium tabular-nums"><span>{t("grandTotal")}</span><span>{formatMoney(preview.grandTotal, preview.currency, locale)}</span></p>
                {liveMargin?.marginPct ? (
                  <p className="flex justify-between tabular-nums"><span>{t("margin")}</span><span>{formatNumber(liveMargin.marginPct, locale)}%</span></p>
                ) : null}
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="q-buyer-notes">{t("buyerNotes")}</Label>
              <Textarea id="q-buyer-notes" name="buyerNotes" maxLength={2000} defaultValue={quote?.buyerNotes ?? ""} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="q-internal">{t("internalNotes")}</Label>
              <Textarea id="q-internal" name="internalNotes" maxLength={4000} defaultValue={quote?.internalNotes ?? ""} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="q-terms">{t("terms")}</Label>
              <Textarea id="q-terms" name="terms" maxLength={4000} defaultValue={quote?.terms ?? ""} />
            </div>
            {canAssign ? (
              <div className="space-y-1.5">
                <Label htmlFor="q-owner">{t("colAssignee")}</Label>
                <NativeSelect id="q-owner" className="min-h-11" value={assignee} onChange={(event) => setAssignee(event.target.value)}>
                  <option value="">{t("none")}</option>
                  {assignees.map((person) => (
                    <option key={person.userId} value={person.userId}>
                      {person.name}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            ) : null}
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={showMrp} onChange={(event) => setShowMrp(event.target.checked)} />
              {t("showMrp")}
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={showImages} onChange={(event) => setShowImages(event.target.checked)} />
              {t("showImages")}
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={reserveOnAccept} onChange={(event) => setReserveOnAccept(event.target.checked)} />
              {t("reserveOnAccept")}
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={reverseCharge} onChange={(event) => setReverseCharge(event.target.checked)} />
              {t("reverseCharge")}
            </label>
            {needsRevise ? (
              <div className="space-y-1.5">
                <Label htmlFor="q-summary">{t("changeSummary")}</Label>
                <Input id="q-summary" value={changeSummary} maxLength={500} onChange={(event) => setChangeSummary(event.target.value)} className="min-h-11" />
              </div>
            ) : null}
            {canManage && !locked ? (
              <Button
                type="button"
                className="min-h-11 cursor-pointer"
                disabled={pending || lines.length === 0}
                onClick={() =>
                  startTransition(async () => {
                    const result = await saveQuotationAction({
                      ...payload(),
                      quotationId: quote?.id,
                      expectedUpdatedAt: quote?.updatedAt,
                      revise: needsRevise,
                      changeSummary: needsRevise ? changeSummary : null,
                      idempotencyKey: idempotencyKey.current,
                    });
                    if (!result.ok) {
                      fail(result);
                      return;
                    }
                    await afterSave(result.data.quotationId, t("savedQuote", { number: result.data.quoteNumber }));
                  })
                }
              >
                {pending ? tCommon("saving") : needsRevise ? t("revise") : t("save")}
              </Button>
            ) : null}
          </fieldset>

          {quote && canManage ? (
            <div className="flex flex-wrap gap-2">
              {quote.requiresMarginApproval && canApprove ? (
                <>
                  <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                    const result = await decideQuotationMarginAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, approve: true, note: null });
                    if (!result.ok) { fail(result); return; }
                    onBanner(t("approve"));
                    router.refresh();
                  })}>
                    {t("approve")}
                  </Button>
                  <Input aria-label={t("rejectNote")} value={rejectNote} onChange={(event) => setRejectNote(event.target.value)} className="min-h-11 max-w-xs" placeholder={t("rejectNote")} />
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending || !rejectNote.trim()} onClick={() => startTransition(async () => {
                    const result = await decideQuotationMarginAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, approve: false, note: rejectNote });
                    if (!result.ok) { fail(result); return; }
                    onBanner(t("reject"));
                    router.refresh();
                  })}>
                    {t("reject")}
                  </Button>
                </>
              ) : null}
              {!quote.requiresMarginApproval && ["draft", "approved", "sent"].includes(quote.status) ? (
                <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                  const result = await sendQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, expiresAt: null });
                  if (!result.ok) { fail(result); return; }
                  onIssued(result.data.linkPath);
                  onBanner(t("linkOnce"));
                  router.refresh();
                })}>
                  {t("send")}
                </Button>
              ) : null}
              {issuedLink ? (
                <>
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => {
                    const url = new URL(issuedLink, window.location.origin).toString();
                    navigator.clipboard.writeText(url).then(
                      () => onBanner(t("linkCopied")),
                      (err: unknown) => {
                        console.error("[quotations] clipboard failed", err);
                        setError(t("linkCopyFailed"));
                      }
                    );
                  }}>
                    {t("copyLink")}
                  </Button>
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => {
                    const url = new URL(issuedLink, window.location.origin).toString();
                    const text = t("shareText", { number: quote.quoteNumber, url });
                    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
                  }}>
                    {t("shareWhatsapp")}
                  </Button>
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => {
                    const url = new URL(issuedLink, window.location.origin).toString();
                    const text = t("shareText", { number: quote.quoteNumber, url });
                    window.location.href = `mailto:?subject=${encodeURIComponent(quote.quoteNumber)}&body=${encodeURIComponent(text)}`;
                  }}>
                    {t("shareEmail")}
                  </Button>
                  <p className="w-full break-all font-mono text-xs tabular-nums">{issuedLink}</p>
                </>
              ) : null}
              {quote.requiresMarginApproval && !canApprove ? <p className="text-sm text-muted-foreground">{t("pdfBlocked")}</p> : (
                <a className="inline-flex min-h-11 cursor-pointer items-center rounded-md border px-4 text-sm" href={`/quotations/${quote.id}/pdf`} target="_blank" rel="noreferrer">
                  {t("downloadPdf")}
                </a>
              )}
              {sandbox && ["sent", "revision_requested"].includes(quote.status) ? (
                <>
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                    const result = await simulateBuyerResponseAction({ quotationId: quote.id, action: "accept", message: null });
                    if (!result.ok) { fail(result); return; }
                    onBanner(t("simulateAccept"));
                    router.refresh();
                  })}>
                    {t("simulateAccept")}
                  </Button>
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                    const result = await simulateBuyerResponseAction({ quotationId: quote.id, action: "request_changes", message: t("buyerMessage") });
                    if (!result.ok) { fail(result); return; }
                    onBanner(t("simulateChanges"));
                    router.refresh();
                  })}>
                    {t("simulateChanges")}
                  </Button>
                </>
              ) : null}
              {["sent", "revision_requested"].includes(quote.status) ? (
                <>
                  <Input aria-label={t("acceptedName")} value={acceptName} maxLength={120} onChange={(event) => setAcceptName(event.target.value)} className="min-h-11 max-w-xs" placeholder={t("acceptedName")} />
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending || !acceptName.trim()} onClick={() => startTransition(async () => {
                    const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "accept", note: acceptName });
                    if (!result.ok) { fail(result); return; }
                    onBanner(t("recordAccept"));
                    router.refresh();
                  })}>
                    {t("recordAccept")}
                  </Button>
                </>
              ) : null}
              {quote.status === "accepted" && canConvert ? (
                <Button type="button" className="min-h-11 cursor-pointer" onClick={() => setConvertOpen(true)}>
                  {t("convert")}
                </Button>
              ) : null}
              {quote.convertedOrderId ? (
                <Link href={`/orders?orderId=${quote.convertedOrderId}`} className="inline-flex min-h-11 items-center text-sm underline-offset-2 hover:underline">
                  {t("openOrder")}
                </Link>
              ) : null}
              {quote.hasPublicLink ? (
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "revoke_link" });
                  if (!result.ok) { fail(result); return; }
                  onBanner(t("revokeLink"));
                  router.refresh();
                })}>
                  {t("revokeLink")}
                </Button>
              ) : null}
              {(quote.reservationState === "reserved" || quote.reservationState === "short") ? (
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "release_stock" });
                  if (!result.ok) { fail(result); return; }
                  onBanner(t("releaseStock"));
                  router.refresh();
                })}>
                  {t("releaseStock")}
                </Button>
              ) : null}
              {quote.status === "draft" ? (
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "delete" });
                  if (!result.ok) { fail(result); return; }
                  onClose();
                  router.refresh();
                })}>
                  {t("deleteQuote")}
                </Button>
              ) : null}
              {!["converted", "cancelled"].includes(quote.status) ? (
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "cancel" });
                  if (!result.ok) { fail(result); return; }
                  onBanner(t("cancelQuote"));
                  router.refresh();
                })}>
                  {t("cancelQuote")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {quote && quote.revisions.length > 0 ? (
            <section className="space-y-2" aria-label={t("revisions")}>
              <h3 className="text-sm font-medium">{t("revisions")}</h3>
              <ul className="space-y-2">
                {quote.revisions.map((rev) => (
                  <li key={`${rev.fromRevision}-${rev.toRevision}`} className="rounded-md border p-3 text-sm">
                    <p className="tabular-nums">
                      {t("revision", { revision: rev.fromRevision })} → {t("revision", { revision: rev.toRevision })}
                    </p>
                    {rev.changeSummary ? <p>{rev.changeSummary}</p> : null}
                    <time className="tabular-nums text-muted-foreground" dateTime={rev.createdAt}>
                      {formatDateTime(rev.createdAt, locale, timeZone)}
                    </time>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {historySlot}
        </form>
        <ConvertDialog
          open={convertOpen && quote != null}
          pending={pending}
          warehouses={warehouses}
          onClose={() => setConvertOpen(false)}
          onConfirm={(input) => {
            if (!quote) return;
            startTransition(async () => {
              const result = await convertQuotationAction({
                quotationId: quote.id,
                expectedUpdatedAt: quote.updatedAt,
                target: input.target,
                warehouseId: input.warehouseId,
                dueDate: input.dueDate,
                overrideCredit: input.overrideCredit,
                notes: input.notes,
                idempotencyKey: convertKey.current,
              });
              if (!result.ok) {
                fail(result);
                return;
              }
              convertKey.current = newIdempotencyKey();
              setConvertOpen(false);
              onBanner(result.data.replayed ? t("alreadyConverted") : t("convertedTo", { order: result.data.orderNumber }));
              router.refresh();
            });
          }}
        />
      </SheetContent>
    </Sheet>
  );
}

function ConvertDialog({
  open,
  pending,
  warehouses,
  onClose,
  onConfirm,
}: {
  open: boolean;
  pending: boolean;
  warehouses: WarehouseDTO[];
  onClose: () => void;
  onConfirm: (input: { target: (typeof QUOTE_CONVERT_TARGETS)[number]; warehouseId: string | null; dueDate: string | null; overrideCredit: boolean; notes: string | null }) => void;
}) {
  const t = useTranslations("quotations");
  const [target, setTarget] = useState<(typeof QUOTE_CONVERT_TARGETS)[number]>("sales_order");
  const [warehouseId, setWarehouseId] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [overrideCredit, setOverrideCredit] = useState(false);
  const [notes, setNotes] = useState("");
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <DialogContent className="space-y-3 p-4">
        <DialogTitle>{t("convertTitle")}</DialogTitle>
        <DialogDescription>{t("convert")}</DialogDescription>
        <fieldset className="space-y-3" disabled={pending}>
          <div className="space-y-1.5">
            <Label htmlFor="convert-target">{t("convertTarget")}</Label>
            <NativeSelect id="convert-target" className="min-h-11" value={target} onChange={(event) => setTarget(event.target.value as (typeof QUOTE_CONVERT_TARGETS)[number])}>
              <option value="sales_order">{t("targetSalesOrder")}</option>
              <option value="proforma">{t("targetProforma")}</option>
              <option value="delivery_challan">{t("targetChallan")}</option>
              <option value="tax_invoice">{t("targetTaxInvoice")}</option>
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="convert-wh">{t("warehouse")}</Label>
            <NativeSelect id="convert-wh" className="min-h-11" value={warehouseId} onChange={(event) => setWarehouseId(event.target.value)}>
              <option value="">{t("none")}</option>
              {warehouses.map((warehouse) => (
                <option key={warehouse.id} value={warehouse.id}>{warehouse.name}</option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="convert-due">{t("dueDate")}</Label>
            <Input id="convert-due" type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} className="min-h-11 tabular-nums" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="convert-notes">{t("convertNotes")}</Label>
            <Textarea id="convert-notes" value={notes} maxLength={2000} onChange={(event) => setNotes(event.target.value)} />
          </div>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="size-4" checked={overrideCredit} onChange={(event) => setOverrideCredit(event.target.checked)} />
            {t("overrideCredit")}
          </label>
          <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => onConfirm({ target, warehouseId: warehouseId || null, dueDate: dueDate || null, overrideCredit, notes: notes.trim() || null })}>
            {t("convertConfirm")}
          </Button>
        </fieldset>
      </DialogContent>
    </Dialog>
  );
}
