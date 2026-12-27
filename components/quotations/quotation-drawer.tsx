"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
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
import {
  LineTax,
  LineTaxSelect,
  NO_TAX_CHOICE,
  RatesMissingNotice,
  SetUpRates,
  taxChoicePayload,
  taxChoicePreview,
  useChangedText,
  type TaxChoice,
} from "@/components/commerce/line-tax";
import { clearAmount, isCharged, newTransport, TransportSection, useOwnTaxLabel, type TransportDraft } from "@/components/commerce/transport-charge";
import { countsStock } from "@/lib/catalog/stock-counted";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { useActionMessage } from "@/components/settings/use-action-message";
import { useClearOnRowChange } from "@/components/ui/field-slot";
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
import { endOfDayIso } from "@/lib/crm/end-of-day";
import { QUOTE_CONVERT_TARGETS, quoteSaveSchema } from "@/lib/crm/schemas";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import type { AddressDto, B2bAccountDto } from "@/lib/orders/dto";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import { formatUnits, isPlainDecimal, parseUnits } from "@/lib/money/decimal";
import type { TaxCodeTable } from "@/lib/tax/rates";
import type { TransportSettingsDTO } from "@/lib/tax/transport-schemas";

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
} & TaxChoice;

type LeadOption = { id: string; title: string; companyName: string | null; priceListId: string | null };
type TaxOption = { id: string; name: string; isDefault: boolean; taxCodes: TaxCodeTable };
type ListOption = { id: string; name: string; currency: string };
type Assignee = { userId: string; name: string };

const emptyAddress: AddressDto = { line1: null, line2: null, city: null, region: null, postalCode: null, countryCode: null };

type SavedLine = QuoteDetail["lines"][number];

const savedTax = (line: SavedLine): TaxChoice =>
  line.taxNote?.kind === "override" ? { taxCode: line.taxCode ?? "", taxReason: line.taxNote.reason ?? "", saveTaxOnItem: false } : NO_TAX_CHOICE;

/** The saved line the Transport charge fields stand for. Anything they cannot show (a list price, 0, a quantity, a discount) stays a normal line. */
function savedTransport(quote: QuoteDetail | null, settings: TransportSettingsDTO | null): SavedLine | undefined {
  return quote?.lines.find(
    (line) =>
      settings?.services.some((s) => s.id === line.productId && (s.isTransportService || s.id === settings.defaultService?.id)) &&
      line.priceSource === "override" &&
      isCharged(line.unitPrice) && /^1(\.0+)?$/.test(line.quantity) && /^0+(\.0+)?$/.test(line.discount)
  );
}

function linesFrom(quote: QuoteDetail | null, transport: SavedLine | undefined): DraftLine[] {
  if (!quote) return [];
  return quote.lines.filter((line) => line !== transport).map((line) => ({
    key: line.id,
    productId: line.productId,
    sku: line.sku,
    description: line.description,
    quantity: line.quantity,
    // Only a typed override stays fixed; list and catalog prices re-resolve so quantity breaks keep applying.
    unitPrice: line.priceSource === "override" ? line.unitPrice : "",
    discount: /^0+(\.0+)?$/.test(line.discount) ? "" : line.discount,
    available: null,
    uom: line.uom,
    ...savedTax(line),
  }));
}

function qtyOk(value: string): boolean {
  return /^\d{1,10}(\.\d{1,4})?$/.test(value) && !/^0+(\.0+)?$/.test(value);
}

/** yyyy-mm-dd in the workspace time zone, so server and browser render the same value. */
function dayIn(iso: string | null | undefined, timeZone: string): string {
  return iso ? new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(iso)) : "";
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
  canOverrideTax,
  canSaveTaxOnItem,
  canSetUpTax,
  transport: transportSettings,
  issuedLink,
  onIssued,
  onBanner,
  onClose,
  historySlot,
  defaultReserve,
  notice,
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
  canOverrideTax: boolean;
  canSaveTaxOnItem: boolean;
  canSetUpTax: boolean;
  transport: TransportSettingsDTO | null;
  issuedLink: string | null;
  onIssued: (path: string) => void;
  onBanner: (message: string) => void;
  onClose: () => void;
  historySlot: React.ReactNode;
  defaultReserve: boolean;
  notice: string | null;
}) {
  const t = useTranslations("quotations");
  const tTax = useTranslations("lineTax");
  const changedText = useChangedText();
  const ownTaxLabel = useOwnTaxLabel();
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const presetAccount = accounts.find((account) => account.id === preset?.accountId);
  const presetLead = leads.find((lead) => lead.id === preset?.leadId);
  const locked = !canManage || quote?.status === "converted" || quote?.status === "cancelled";
  // A read-only quotation simply lists its transport with the other lines.
  const [savedCharge] = useState(() => (locked ? undefined : savedTransport(quote, transportSettings)));
  const [lines, setLines] = useState<DraftLine[]>(() => linesFrom(quote, savedCharge));
  const [transport, setTransport] = useState<TransportDraft>(() =>
    savedCharge ? { productId: savedCharge.productId ?? "", amount: formatUnits(parseUnits(savedCharge.unitPrice)), ...savedTax(savedCharge) } : newTransport(transportSettings)
  );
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
  const [reserveOnAccept, setReserveOnAccept] = useState(quote?.reserveOnAccept ?? defaultReserve);
  const [assignee, setAssignee] = useState(quote?.assignedUserId ?? "");
  const [preview, setPreview] = useState<QuotePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "quotation", labels: { lines: t("linesLabel"), expiresAt: t("expiresOn") } });
  const [pending, startTransition] = useTransition();
  const [, startPreview] = useTransition();
  const [convertOpen, setConvertOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [acceptName, setAcceptName] = useState("");
  const [changeSummary, setChangeSummary] = useState("");
  const savedExpiry = dayIn(quote?.expiresAt, timeZone);
  const [expiresOn, setExpiresOn] = useState(savedExpiry);
  // Actions act on the saved quote, so they are blocked while the form holds unsaved edits.
  const [dirty, setDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirming, setConfirming] = useState<"cancel" | "delete" | "revoke_link" | null>(null);
  const idempotencyKey = useRef(newIdempotencyKey());
  const convertKey = useRef(newIdempotencyKey());
  const formRef = useRef<HTMLFormElement | null>(null);
  const attachForm = useCallback((element: HTMLFormElement | null) => {
    formRef.current = element;
  }, []);
  const previewSeq = useRef(0);
  const currencyRef = useRef<string | null>(null);

  const currencyCode = /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : "";
  const account = accounts.find((item) => item.id === accountId);
  const taxCodes = taxProfiles.find((p) => (taxProfileId ? p.id === taxProfileId : p.isDefault))?.taxCodes;
  const hasTransport = isCharged(transport.amount);
  /** Transport is the last line of the quotation. */
  const transportPath = `lines.${lines.length}`;
  useClearOnRowChange(fields.clear, "lines", [...lines.map((line) => line.key), hasTransport ? "transport" : ""].join(" "));
  const documentCurrency = currencyCode || account?.currency || baseCurrency || "";
  const needsRevise = quote != null && ["sent", "revision_requested", "accepted"].includes(quote.status);

  useEffect(() => {
    if (currencyRef.current === null) {
      currencyRef.current = documentCurrency;
      return;
    }
    if (currencyRef.current !== documentCurrency) {
      currencyRef.current = documentCurrency;
      // Amounts typed in the old currency are meaningless in the new one.
      setLines((current) => current.map((line) => ({ ...line, unitPrice: "", discount: "" })));
      setTransport(clearAmount);
      setDiscountValue("");
    }
  }, [documentCurrency]);

  const fail = (result: ActionFailure) => setError(fields.report(result));
  /** For the steps that are not part of this form (convert). */
  function failStep(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function addresses() {
    const form = formRef.current;
    if (!form) return { billingAddress: billing, shippingAddress: shipping };
    const fd = new FormData(form);
    return { billingAddress: readAddress(fd, "billingAddress"), shippingAddress: readAddress(fd, "shippingAddress") };
  }

  // Whoever cannot change GST sends a manager's choice back unchanged, reason included: anything else is refused.
  function payload<T>(tax: (choice: TaxChoice) => T) {
    const addr = addresses();
    return {
      dealId: dealId || null,
      leadId: leadId || null,
      // A contact belongs to one customer: drop it when the customer changes.
      contactId: quote && leadId === (quote.leadId ?? "") && accountId === (quote.b2bAccountId ?? "") ? quote.contactId : null,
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
      // Cleared means "use the default validity"; untouched keeps the saved instant while it is ahead.
      expiresAt: !expiresOn
        ? null
        : expiresOn !== savedExpiry
          ? endOfDayIso(expiresOn, timeZone)
          : quote?.expiresAt && Date.parse(quote.expiresAt) > Date.now()
            ? quote.expiresAt
            : null,
      buyerNotes: String(new FormData(formRef.current ?? undefined).get("buyerNotes") ?? "") || null,
      internalNotes: String(new FormData(formRef.current ?? undefined).get("internalNotes") ?? "") || null,
      terms: String(new FormData(formRef.current ?? undefined).get("terms") ?? "") || null,
      showImages,
      showMrp,
      reserveOnAccept: warehouseId ? reserveOnAccept : false,
      lines: [
        ...lines.map((line) => ({
        productId: line.productId,
        description: line.description.trim() || null,
        quantity: line.quantity,
        ...(line.unitPrice.trim() ? { unitPrice: line.unitPrice.trim() } : {}),
        ...(line.discount.trim() && !/^0+(\.0+)?$/.test(line.discount.trim()) ? { discount: line.discount.trim() } : {}),
        uom: line.uom || undefined,
        ...tax(line),
        })),
        ...(hasTransport ? [{ productId: transport.productId, description: null, quantity: "1", unitPrice: transport.amount.trim(), ...tax(transport) }] : []),
      ],
    };
  }

  const previewKey = JSON.stringify({
    lines,
    transport,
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
    // A read-only quote shows its saved figures: re-pricing it would use today's rates and tax.
    if (
      locked ||
      (lines.length === 0 && !hasTransport) ||
      (hasTransport && (!transport.productId || !isPlainDecimal(transport.amount.trim()))) ||
      lines.some((line) => !qtyOk(line.quantity) || (!line.productId && !line.unitPrice.trim()))
    ) {
      previewSeq.current += 1;
      setPreview(null);
      return;
    }
    const seq = ++previewSeq.current;
    const timer = setTimeout(() => {
      startPreview(async () => {
        const result = await previewQuotationAction({ ...(canOverrideTax ? payload(taxChoicePreview) : payload(taxChoicePayload)), quotationId: quote?.id });
        if (seq !== previewSeq.current) return;
        if (!result.ok) {
          setError(message(result));
          setPreview(null);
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
    setPriceListId(next.priceListId ?? "");
  }

  function addProduct(hit: ProductSearchHit) {
    setDirty(true);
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
        available: countsStock(hit) ? hit.available : null,
        uom: hit.uom || "ea",
        ...NO_TAX_CHOICE,
      },
    ]);
  }

  // An untouched saved quote shows its stored figures, the ones Send and Approve act on; live
  // re-pricing appears once the form is edited. Stock badges stay live either way.
  const live = quote && !dirty ? null : preview;
  const liveMargin = live?.margin ?? null;
  const savedStaff = quote?.view === "staff" ? quote : null;
  const totals = live ?? (quote && !dirty ? quote : null);
  const figures = (index: number, saved: SavedLine | undefined) => (live ? (live.lines.length === lines.length + (hasTransport ? 1 : 0) ? live.lines[index] : undefined) : quote && !dirty ? saved : undefined);
  const isFallback = (line: ReturnType<typeof figures>) => (line ? ("taxNote" in line ? line.taxNote?.kind === "fallback" : line.taxFallback) : false);
  const transportLine = hasTransport ? figures(lines.length, savedCharge) : undefined;

  async function afterSave(quotationId: string, text: string) {
    idempotencyKey.current = newIdempotencyKey();
    onBanner(text);
    router.push(`/quotations?quotationId=${quotationId}`, { scroll: false });
    router.refresh();
  }

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (next || pending) return;
        if (dirty) setConfirmClose(true);
        else onClose();
      }}
    >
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
        <ErrorForm form={fields} onAttach={attachForm} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4" onSubmit={(event) => event.preventDefault()}>
          {notice ? <Alert variant="success">{notice}</Alert> : null}
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {confirmClose ? (
            <Alert variant="destructive">
              <p>{t("discardTitle")}</p>
              <Button type="button" variant="outline" className="mt-2 min-h-11 cursor-pointer" onClick={onClose}>
                {t("discard")}
              </Button>
            </Alert>
          ) : null}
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
          <fieldset className="space-y-4" disabled={pending || locked} onChange={() => setDirty(true)}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="q-lead">{t("lead")}</Label>
                <NativeSelect
                  id="q-lead" data-field="leadId"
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
                <NativeSelect id="q-account" data-field="b2bAccountId" className="min-h-11" value={accountId} onChange={(event) => chooseAccount(event.target.value)}>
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
                <NativeSelect id="q-warehouse" data-field="warehouseId" className="min-h-11" value={warehouseId} onChange={(event) => {
                  setWarehouseId(event.target.value);
                  setLines((current) => current.map((line) => ({ ...line, available: null })));
                }}>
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
                <Input id="q-currency" data-field="currency" value={currency} maxLength={3} placeholder={t("currencyHint")} onChange={(event) => setCurrency(event.target.value)} className="min-h-11 font-mono uppercase tabular-nums" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-list">{t("priceList")}</Label>
                <NativeSelect id="q-list" data-field="priceListId" className="min-h-11" value={priceListId} onChange={(event) => setPriceListId(event.target.value)}>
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
                <NativeSelect id="q-tax" data-field="taxProfileId" className="min-h-11" value={taxProfileId} onChange={(event) => {
                  setTaxProfileId(event.target.value);
                  // Codes belong to one tax profile.
                  setLines((current) => current.map((line) => ({ ...line, ...NO_TAX_CHOICE })));
                  setTransport((current) => ({ ...current, ...NO_TAX_CHOICE }));
                }}>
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
                <Input id="q-buyer" data-field="buyer.name" value={buyerName} maxLength={200} onChange={(event) => setBuyerName(event.target.value)} className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-phone">{t("buyerPhone")}</Label>
                <Input id="q-phone" data-field="buyer.phone" value={buyerPhone} maxLength={24} onChange={(event) => setBuyerPhone(event.target.value)} className="min-h-11 tabular-nums" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-email">{t("buyerEmail")}</Label>
                <Input id="q-email" data-field="buyer.email" type="email" value={buyerEmail} maxLength={254} onChange={(event) => setBuyerEmail(event.target.value)} className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="q-taxid">{t("buyerTaxId")}</Label>
                <Input id="q-taxid" data-field="buyer.taxId" value={buyerTaxId} maxLength={32} onChange={(event) => setBuyerTaxId(event.target.value)} className="min-h-11 font-mono uppercase tabular-nums" />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="q-pos">{t("placeOfSupply")}</Label>
              <Input id="q-pos" data-field="placeOfSupply" value={placeOfSupply} maxLength={10} onChange={(event) => setPlaceOfSupply(event.target.value)} className="min-h-11 font-mono uppercase" />
            </div>
            <div key={addressKey} className="grid gap-3 lg:grid-cols-2" onChange={() => setAddressTick((value) => value + 1)}>
              <AddressFields prefix="billingAddress" legend={t("billing")} defaults={billing} />
              <AddressFields prefix="shippingAddress" legend={t("shipping")} defaults={shipping} />
            </div>
            {!locked ? (
              <div className="space-y-2">
                {/* Typing in the search box is not an edit. */}
                <div onChange={(event) => event.stopPropagation()}>
                  <SkuCombobox label={t("addProduct")} warehouseId={warehouseId || null} stockLabel={t("available")} onPick={addProduct} />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 cursor-pointer"
                  onClick={() => {
                    setDirty(true);
                    setLines((current) => [
                      ...current,
                      { key: crypto.randomUUID(), productId: null, sku: null, description: "", quantity: "1", unitPrice: "", discount: "", available: null, uom: "ea", ...NO_TAX_CHOICE },
                    ]);
                  }}
                >
                  {t("customLine")}
                </Button>
              </div>
            ) : null}
            <ul className="space-y-3">
              {lines.map((line, index) => {
                const resolved = figures(index, quote?.lines.find((saved) => saved.id === line.key));
                const taxFallback = isFallback(resolved);
                const available = preview?.lines[index] ? preview.lines[index]!.available : line.available;
                const savedLine = savedStaff?.lines.find((saved) => saved.id === line.key);
                const cost = liveMargin ? (liveMargin.lines[index] ?? null) : savedLine ? { costPrice: savedLine.costPrice, marginPct: savedLine.marginPct } : null;
                return (
                  <li key={line.key} className="space-y-2 rounded-md border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm">
                        {line.sku ? <span className="font-mono tabular-nums">{line.sku}</span> : null}
                        {line.sku ? " · " : null}
                        {line.description}
                      </p>
                      {available != null ? (
                        <StatusBadge tone={Number(available) >= Number(line.quantity) && Number(available) > 0 ? "success" : "warning"}>
                          {t("available")} <span className="tabular-nums">{formatNumber(available, locale)}</span>
                        </StatusBadge>
                      ) : null}
                    </div>
                    {!line.productId ? (
                      <div className="space-y-1.5">
                        <Label htmlFor={`desc-${line.key}`}>{t("description")}</Label>
                        <Input id={`desc-${line.key}`} data-field={`lines.${index}.description`} value={line.description} maxLength={300} className="min-h-11" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, description: event.target.value } : item)))} />
                      </div>
                    ) : null}
                    <div className="grid gap-2 sm:grid-cols-3">
                      <div className="space-y-1.5">
                        <Label htmlFor={`qty-${line.key}`}>{t("qty")}</Label>
                        <Input id={`qty-${line.key}`} data-field={`lines.${index}.quantity`} inputMode="decimal" value={line.quantity} className="min-h-11 tabular-nums" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, quantity: event.target.value } : item)))} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`price-${line.key}`}>{t("unitPrice")}</Label>
                        <Input id={`price-${line.key}`} data-field={`lines.${index}.unitPrice`} inputMode="decimal" value={line.unitPrice} placeholder={resolved ? formatMoney(resolved.unitPrice, totals?.currency, locale) : undefined} className="min-h-11 tabular-nums" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, unitPrice: event.target.value } : item)))} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`disc-${line.key}`}>{t("discount")}</Label>
                        <Input id={`disc-${line.key}`} data-field={`lines.${index}.discount`} inputMode="decimal" value={line.discount} className="min-h-11 tabular-nums" onChange={(event) => setLines((current) => current.map((item) => (item.key === line.key ? { ...item, discount: event.target.value } : item)))} />
                      </div>
                    </div>
                    {resolved ? (
                      <p className="text-sm tabular-nums text-muted-foreground">
                        {t("resolved")}: {formatMoney(resolved.unitPrice, totals?.currency, locale)} · {formatMoney(resolved.lineTotal, totals?.currency, locale)}
                      </p>
                    ) : null}
                    {resolved ? (
                      <LineTax code={resolved.taxCode} rate={resolved.taxRate} fallback={taxFallback}>
                        {/* Managers see the reason in the field below. */}
                        {line.taxCode && (locked || !canOverrideTax) ? <span className="block text-xs">{changedText(line.taxReason)}</span> : null}
                      </LineTax>
                    ) : null}
                    {!locked && canOverrideTax ? (
                      <LineTaxSelect
                        id={`tax-${line.key}`}
                        name={line.description || t("customLine")}
                        field={`lines.${index}`}
                        table={taxCodes}
                        value={line}
                        ownLabel={line.productId ? ownTaxLabel(transportSettings?.services.find((s) => s.id === line.productId)?.serviceTaxMode) : tTax("ownDefault")}
                        canSaveOnItem={canSaveTaxOnItem && line.productId !== null && transportSettings?.services.find((s) => s.id === line.productId)?.serviceTaxMode !== "same_as_goods"}
                        onChange={({ taxCode, taxReason, saveTaxOnItem }) => {
                          setDirty(true);
                          setLines((current) => current.map((item) => (item.key === line.key ? { ...item, taxCode, taxReason, saveTaxOnItem } : item)));
                        }}
                      />
                    ) : null}
                    {cost ? (
                      <p className="text-sm tabular-nums">
                        {t("cost")}: {formatMoney(cost.costPrice, live?.baseCurrency ?? savedStaff?.baseCurrency ?? baseCurrency, locale)} · {t("margin")}: {cost.marginPct ? `${formatNumber(cost.marginPct, locale)}%` : "—"}
                      </p>
                    ) : null}
                    {!locked ? (
                      <Button type="button" variant="outline" className="min-h-11 cursor-pointer" onClick={() => { setDirty(true); setLines((current) => current.filter((item) => item.key !== line.key)); fields.clear("lines"); }}>
                        {t("removeLine")}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {lines.length === 0 && !hasTransport ? <p className="text-sm text-muted-foreground">{t("noLines")}</p> : null}
            <FormFieldError form={fields} name="lines" />
            {!locked && canOverrideTax ? <SetUpRates table={taxCodes} /> : null}
            {locked ? null : (
              <TransportSection
                id="q-transport"
                settings={transportSettings}
                canSetUp={canSetUpTax}
                names={hasTransport ? { productId: `${transportPath}.productId`, amount: `${transportPath}.unitPrice`, tax: transportPath } : {}}
                value={transport}
                onChange={(next) => {
                  setDirty(true);
                  setTransport(next);
                }}
                tax={transportLine ? { code: transportLine.taxCode, rate: transportLine.taxRate, fallback: isFallback(transportLine) ?? false } : null}
                table={taxCodes}
                canOverrideTax={canOverrideTax}
                canSaveOnItem={canSaveTaxOnItem}
              />
            )}
            {!locked && !canOverrideTax && transportSettings?.ratesMissing ? <RatesMissingNotice gst={transportSettings.isGst} /> : null}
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
                <Input id="q-discount-value" data-field="discount.value" inputMode="decimal" value={discountValue} onChange={(event) => setDiscountValue(event.target.value)} className="min-h-11 tabular-nums" />
              </div>
            </div>
            {totals ? (
              <div className="space-y-1 rounded-md border p-3 text-sm">
                <p className="flex justify-between tabular-nums"><span>{t("subtotal")}</span><span>{formatMoney(totals.subtotal, totals.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("discount")}</span><span>{formatMoney(totals.discountTotal, totals.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("tax")}</span><span>{formatMoney(totals.taxTotal, totals.currency, locale)}</span></p>
                <p className="flex justify-between tabular-nums"><span>{t("rounding")}</span><span>{formatMoney(totals.roundingAdjustment, totals.currency, locale)}</span></p>
                <p className="flex justify-between font-medium tabular-nums"><span>{t("grandTotal")}</span><span>{formatMoney(totals.grandTotal, totals.currency, locale)}</span></p>
                {liveMargin?.marginPct ? (
                  <p className="flex justify-between tabular-nums"><span>{t("margin")}</span><span>{formatNumber(liveMargin.marginPct, locale)}%</span></p>
                ) : null}
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="q-expires">{t("expiresOn")}</Label>
              <Input id="q-expires" data-field="expiresAt" type="date" value={expiresOn} onChange={(event) => setExpiresOn(event.target.value)} className="min-h-11 tabular-nums" />
            </div>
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
                <NativeSelect id="q-owner" data-field="assignedUserId" className="min-h-11" value={assignee} onChange={(event) => setAssignee(event.target.value)}>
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
                <Input id="q-summary" data-field="changeSummary" value={changeSummary} maxLength={500} onChange={(event) => setChangeSummary(event.target.value)} className="min-h-11" />
              </div>
            ) : null}
            {canManage && !locked ? (
              <Button
                type="button"
                data-form-actions
                className="min-h-11 cursor-pointer"
                disabled={pending || (lines.length === 0 && !hasTransport)}
                onClick={() => {
                  const input = {
                    ...payload(taxChoicePayload),
                    quotationId: quote?.id,
                    expectedUpdatedAt: quote?.updatedAt,
                    revise: needsRevise,
                    changeSummary: needsRevise ? changeSummary : null,
                    idempotencyKey: idempotencyKey.current,
                  };
                  if (hasTransport && !transport.productId) return fields.show({ [`${transportPath}.productId`]: "required" });
                  if (!fields.validate(quoteSaveSchema, input)) return;
                  startTransition(async () => {
                    const result = await saveQuotationAction(input);
                    if (!result.ok) {
                      fail(result);
                      return;
                    }
                    fields.saved();
                    await afterSave(result.data.quotationId, t("savedQuote", { number: result.data.quoteNumber }));
                  });
                }}
              >
                {pending ? tCommon("saving") : needsRevise ? t("revise") : t("save")}
              </Button>
            ) : null}
          </fieldset>

          {quote && !canManage ? (
            <div className="flex flex-wrap gap-2">
              {!quote.requiresMarginApproval ? (
                <a className="inline-flex min-h-11 cursor-pointer items-center rounded-md border px-4 text-sm" href={`/quotations/${quote.id}/pdf`} target="_blank" rel="noreferrer">
                  {t("downloadPdf")}
                </a>
              ) : null}
              {quote.convertedOrderId ? (
                <Link href={`/orders?orderId=${quote.convertedOrderId}`} className="inline-flex min-h-11 items-center text-sm underline-offset-2 hover:underline">
                  {t("openOrder")}
                </Link>
              ) : null}
            </div>
          ) : null}
          {quote && canManage && dirty ? <Alert>{t("unsavedBlock")}</Alert> : null}
          {quote && canManage && !dirty ? (
            <div className="flex flex-wrap gap-2">
              {quote.status === "draft" && quote.requiresMarginApproval ? (
                <Button type="button" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "submit_margin" });
                  if (!result.ok) { fail(result); return; }
                  onBanner(t("submittedForApproval"));
                  router.refresh();
                })}>
                  {t("submitForApproval")}
                </Button>
              ) : null}
              {quote.status === "pending_margin_approval" && canApprove ? (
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
                    const result = await simulateBuyerResponseAction({ quotationId: quote.id, action: "request_changes", message: t("simulateChanges") });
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
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => confirming !== "revoke_link" ? setConfirming("revoke_link") : startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "revoke_link" });
                  if (!result.ok) { fail(result); return; }
                  onBanner(t("revokeLink"));
                  router.refresh();
                })}>
                  {confirming === "revoke_link" ? t("confirmAgain") : t("revokeLink")}
                </Button>
              ) : null}
              {canConvert && quote.reservationState === "reserved" ? (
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
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => confirming !== "delete" ? setConfirming("delete") : startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "delete" });
                  if (!result.ok) { fail(result); return; }
                  onClose();
                  router.refresh();
                })}>
                  {confirming === "delete" ? t("confirmAgain") : t("deleteQuote")}
                </Button>
              ) : null}
              {!["converted", "cancelled"].includes(quote.status) ? (
                <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => confirming !== "cancel" ? setConfirming("cancel") : startTransition(async () => {
                  const result = await transitionQuotationAction({ quotationId: quote.id, expectedUpdatedAt: quote.updatedAt, action: "cancel" });
                  if (!result.ok) { fail(result); return; }
                  onBanner(t("cancelQuote"));
                  router.refresh();
                })}>
                  {confirming === "cancel" ? t("confirmAgain") : t("cancelQuote")}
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
        </ErrorForm>
        <ConvertDialog
          open={convertOpen && quote != null}
          defaultWarehouseId={quote?.warehouseId ?? ""}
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
                failStep(result);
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
  defaultWarehouseId,
  pending,
  warehouses,
  onClose,
  onConfirm,
}: {
  open: boolean;
  defaultWarehouseId: string;
  pending: boolean;
  warehouses: WarehouseDTO[];
  onClose: () => void;
  onConfirm: (input: { target: (typeof QUOTE_CONVERT_TARGETS)[number]; warehouseId: string | null; dueDate: string | null; overrideCredit: boolean; notes: string | null }) => void;
}) {
  const t = useTranslations("quotations");
  const [target, setTarget] = useState<(typeof QUOTE_CONVERT_TARGETS)[number]>("sales_order");
  const [warehouseId, setWarehouseId] = useState(defaultWarehouseId);
  const [dueDate, setDueDate] = useState("");
  const [overrideCredit, setOverrideCredit] = useState(false);
  const [notes, setNotes] = useState("");
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !pending) onClose(); }}>
      <DialogContent className="max-h-[90dvh] space-y-3 overflow-y-auto p-4">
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
