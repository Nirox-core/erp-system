"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { useFocusNext } from "@/components/forms/use-focus-next";
import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { issueInvoiceAction } from "@/app/(dashboard)/invoices/actions";
import { setOrderShippingModeAction } from "@/app/(dashboard)/logistics/actions";
import { markOrderTaxCheckedAction, overrideOrderLineTaxAction, transitionOrderAction } from "@/app/(dashboard)/orders/actions";
import { useActionErrorToast } from "@/components/ui/toaster";
import { useActionMessage } from "@/components/settings/use-action-message";
import { orderStatusTone, StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { LineTax, LineTaxSelect, NO_TAX_CHOICE, SetUpRates, taxChoicePayload, useChangedText, type TaxChoice } from "@/components/commerce/line-tax";
import { OrderBatches } from "@/components/orders/order-batches";
import { hasTaxInvoice, OrderTransport } from "@/components/orders/order-transport";
import { EwayBillCard } from "@/components/invoices/eway-bill-card";
import { OrderLabelPanel } from "@/components/logistics/order-label-panel";
import { ScanPackLink, solvedByPackScan } from "@/components/logistics/scan-pack-link";
import { ShippingModeBadge } from "@/components/logistics/logistics-badges";
import { RecordRefundForm, RefundList } from "@/components/returns/refund-form";
import { channelKey, orderStatusKey } from "@/lib/i18n-keys";
import { canChangeShippingMode, orderShippingMode, type ShippingMode } from "@/lib/logistics/routing";
import { formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import type { OrderBatchAllocationDTO } from "@/lib/inventory/dto";
import type { CashRefundRegisterDto, OrderDetail, OrderEwayBillDto } from "@/lib/orders/dto";
import type { RefundDto } from "@/lib/returns/dto";
import { DOCUMENT_TYPES, ORDER_TRANSITIONS, type OrderStatus, invoiceIssueSchema, orderLineTaxSchema, orderTransitionSchema } from "@/lib/orders/schemas";
import type { TaxCodeTable } from "@/lib/tax/rates";
import type { TransportSettingsDTO } from "@/lib/tax/transport-schemas";

import { orderTags } from "./urgency";

function formatAddress(address: OrderDetail["shippingAddress"]): string {
  if (!address) return "";
  return [address.line1, address.line2, address.city, address.region, address.postalCode, address.countryCode]
    .filter((part) => part && part.trim())
    .join(", ");
}

function isOrderStatus(value: string): value is OrderStatus {
  return value in ORDER_TRANSITIONS;
}

/** The order's tax invoice and what was paid back on it. */
export type OrderRefunds = {
  invoiceId: string;
  invoiceNumber: string;
  currency: string;
  owedToBuyer: string;
  refunds: RefundDto[];
  /** Open registers; null for roles that may not refund. */
  registers: CashRefundRegisterDto[] | null;
};

export function OrderDetailDrawer({
  order,
  nowMs,
  canManage,
  canFulfil,
  canDocuments,
  canViewMoney,
  canOverrideTax,
  canSaveTaxOnItem,
  transport,
  taxProfiles,
  canLogisticsView,
  canLogisticsDispatch,
  canManageShippingMode,
  ewayBills,
  batchAllocations,
  orderRefunds,
  canCreateReturn,
  timeZone,
  historySlot,
  onClose,
}: {
  order: OrderDetail;
  nowMs: number;
  canManage: boolean;
  canFulfil: boolean;
  canDocuments: boolean;
  canViewMoney: boolean;
  canOverrideTax: boolean;
  canSaveTaxOnItem: boolean;
  transport: TransportSettingsDTO | null;
  taxProfiles: { id: string; isDefault: boolean; taxCodes: TaxCodeTable }[];
  canLogisticsView: boolean;
  canLogisticsDispatch: boolean;
  canManageShippingMode: boolean;
  /** Transport details only, never an amount; empty outside India and for roles that do not dispatch. */
  ewayBills: OrderEwayBillDto[];
  /** Quantities and dates only; empty for roles without the stock ledger. */
  batchAllocations: OrderBatchAllocationDTO[];
  /** null without an invoice, and for roles that see no amounts. */
  orderRefunds: OrderRefunds | null;
  canCreateReturn: boolean;
  timeZone: string;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("orders");
  const tTax = useTranslations("lineTax");
  const changedText = useChangedText();
  const focusNext = useFocusNext();
  const tChannels = useTranslations("channels");
  const tCommon = useTranslations("common");
  const tReturns = useTranslations("returns");
  const tRefunds = useTranslations("refunds");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "order-status" });
  const taxFields = useFormErrors({ groupKey: "order-line-tax" });
  const documentFields = useFormErrors({ groupKey: "order-document" });
  const [scanFirst, setScanFirst] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const idempotencyKey = useRef(newIdempotencyKey());
  const invoiceKeys = useRef(new Map<string, string>());
  const [taxLine, setTaxLine] = useState<number | null>(null);
  const [taxChoice, setTaxChoice] = useState<TaxChoice>(NO_TAX_CHOICE);
  const taxCodes = taxProfiles.find((p) => (order.taxProfileId ? p.id === order.taxProfileId : p.isDefault))?.taxCodes;
  const canChangeTax = canOverrideTax && order.taxState === "editable" && !!taxCodes?.usesCodes;
  const ratesMissing = taxCodes?.codes.length === 0;
  const closeTax = (lineNo: number) => {
    focusNext(`order-tax-change-${lineNo}`);
    setTaxLine(null);
  };
  const canIssue =
    canManage && !order.externalOrderId && order.channel !== "offline_pos" && !["cancelled", "return_rto"].includes(order.status);
  const tags = orderTags(order, nowMs);
  const nextStatuses = isOrderStatus(order.status) ? ORDER_TRANSITIONS[order.status] : [];
  const shippingMode = orderShippingMode(order);
  const showShippingToggle = canManageShippingMode && canChangeShippingMode(order);

  const allowed = nextStatuses.filter((status) => {
    if (status === "confirmed" || status === "cancelled") return canManage;
    return canFulfil;
  });
  // Managers may still pack such an order without a scan; warehouse staff may not.
  // An invoice may come before packing: its units count as fulfilled while they are still on the shelf.
  const onShelf = order.status === "confirmed" || order.status === "packed";
  const holdsBatches = onShelf && batchAllocations.some((a) => Number(a.reservedQty) + Number(a.returnableQty) > 0);
  const canScanPack = canFulfil && (order.status === "confirmed" || (order.status === "packed" && holdsBatches));

  function onTransition(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fd = new FormData(form);
    setError(null);
    setScanFirst(false);
    setNotice(null);
    const input = {
      orderId: order.id,
      toStatus: String(fd.get("toStatus") ?? "") as "confirmed" | "packed" | "shipped" | "delivered" | "cancelled" | "return_rto",
      expectedUpdatedAt: order.updatedAt,
      reason: String(fd.get("reason") ?? "") || null,
      returnCondition: (String(fd.get("returnCondition") ?? "") || null) as "resellable" | "damaged" | null,
      carrier: String(fd.get("carrier") ?? "") || null,
      trackingNumber: String(fd.get("trackingNumber") ?? "") || null,
      idempotencyKey: idempotencyKey.current,
    };
    if (!fields.validate(orderTransitionSchema, input)) return;
    startTransition(async () => {
      const result = await transitionOrderAction(input);
      if (!result.ok) {
        setError(fields.report(result));
        setScanFirst(solvedByPackScan(result));
        return;
      }
      idempotencyKey.current = newIdempotencyKey();
      fields.saved();
      setNotice(result.data.replayed ? t("replayed") : t("statusSaved"));
      router.refresh();
    });
  }

  function saveTax(lineNo: number) {
    setError(null);
    setNotice(null);
    const { taxReason, saveTaxCodeOnItem } = taxChoicePayload(taxChoice);
    const input = {
      orderId: order.id,
      lineNo,
      taxCode: taxChoice.taxCode,
      reason: taxReason,
      saveTaxCodeOnItem,
      expectedUpdatedAt: order.updatedAt,
      idempotencyKey: idempotencyKey.current,
    };
    if (!taxFields.validate(orderLineTaxSchema, input)) return;
    startTransition(async () => {
      const result = await overrideOrderLineTaxAction(input);
      if (!result.ok) {
        setError(taxFields.report(result));
        return;
      }
      idempotencyKey.current = newIdempotencyKey();
      closeTax(lineNo);
      taxFields.saved(result.data.replayed ? t("replayed") : t("taxSaved"));
      router.refresh();
    });
  }

  function markTaxChecked() {
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const result = await markOrderTaxCheckedAction({ orderId: order.id, noteIds: order.uncheckedTaxNoteIds });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
        return;
      }
      setNotice(t("taxCheckedNotice"));
      router.refresh();
    });
  }

  function onIssue(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const documentType = String(fd.get("documentType")) as (typeof DOCUMENT_TYPES)[number];
    const key = invoiceKeys.current.get(documentType) ?? newIdempotencyKey();
    invoiceKeys.current.set(documentType, key);
    setError(null);
    setNotice(null);
    const input = {
      orderId: order.id,
      documentType,
      dueDate: String(fd.get("dueDate") ?? "") || null,
      overrideCredit: fd.get("overrideCredit") === "on",
      notes: null,
      idempotencyKey: key,
    };
    if (!documentFields.validate(invoiceIssueSchema, input)) return;
    startTransition(async () => {
      const result = await issueInvoiceAction(input);
      if (!result.ok) {
        setError(documentFields.report(result));
        return;
      }
      invoiceKeys.current.delete(documentType);
      documentFields.saved();
      setNotice(result.data.replayed ? t("replayed") : t("documentIssued", { number: result.data.invoiceNumber }));
      router.refresh();
    });
  }

  const timeline: { label: string; at: string | null }[] = [
    { label: t("timelinePlaced"), at: order.placedAt },
    { label: t("timelineConfirmed"), at: order.confirmedAt },
    { label: t("timelinePacked"), at: order.packedAt },
    { label: t("timelineShipped"), at: order.shippedAt },
    { label: t("timelineDelivered"), at: order.deliveredAt },
    { label: t("timelineCancelled"), at: order.cancelledAt },
    { label: t("timelineReturned"), at: order.returnedAt },
  ];

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle className="font-mono tabular-nums">{order.orderNumber ?? order.externalOrderId ?? t("untitled")}</SheetTitle>
          <SheetDescription>{tChannels(channelKey(order.channel))}</SheetDescription>
        </SheetHeader>
        <div className="mt-4 flex flex-wrap gap-2">
          <StatusBadge tone={orderStatusTone(order.status)}>{t(`status.${orderStatusKey(order.status)}`)}</StatusBadge>
          {tags.includes("sla") ? <StatusBadge tone="warning">{t("tagSla")}</StatusBadge> : null}
          {tags.includes("overdue") ? <StatusBadge tone="danger">{t("tagOverdue")}</StatusBadge> : null}
          {tags.includes("cod") ? <StatusBadge tone="info">{t("tagCod")}</StatusBadge> : null}
          {order.stockShort ? <StatusBadge tone="danger">{t("stockShort")}</StatusBadge> : null}
          {order.taxToCheck ? <StatusBadge tone="warning">{t("tagTax")}</StatusBadge> : null}
        </div>
        {order.store ? (
          <p className="mt-3 text-sm">
            <span className="text-muted-foreground">{t("soldOn")}</span> {order.store.name} ·{" "}
            <span className="text-muted-foreground">{t("storeRef")}</span> <span className="font-mono tabular-nums">{order.store.orderRef}</span>
          </p>
        ) : null}
        {order.oversoldStores.length > 0 ? (
          <Alert className="mt-3 space-y-1 border-amber-600/40 text-amber-800 dark:text-amber-300">
            <p className="font-medium">{t("oversoldTitle")}</p>
            <ul className="space-y-0.5 text-sm tabular-nums">
              {order.oversoldStores.map((s) => (
                <li key={`${s.store}:${s.sku}`}>
                  {t("oversoldLine", { store: s.store, sku: s.sku, shown: formatNumber(String(s.websiteQty), locale), left: formatNumber(s.available, locale) })}
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}
        {error ? (
          <Alert variant="destructive" className="mt-3 space-y-2">
            <p>{error}</p>
            {scanFirst ? <ScanPackLink orderId={order.id} className="w-full text-foreground" /> : null}
          </Alert>
        ) : null}
        {notice ? <Alert variant="success" className="mt-3">{notice}</Alert> : null}

        <div className="mt-4 flex flex-wrap gap-2">
          {canLogisticsView ? (
            <Button variant="outline" className="min-h-11" asChild>
              <a
                href={
                  canLogisticsDispatch
                    ? `/logistics?orderId=${order.id}`
                    : `/logistics?q=${encodeURIComponent(order.orderNumber ?? order.externalOrderId ?? order.id)}`
                }
              >
                {t("shipTrack")}
              </a>
            </Button>
          ) : null}
          {canScanPack && !scanFirst ? <ScanPackLink orderId={order.id} /> : null}
          {canCreateReturn && ["shipped", "delivered", "return_rto"].includes(order.status) ? (
            <Button variant="outline" className="min-h-11" asChild>
              <Link href={`/returns?new=1&orderId=${order.id}`}>{tReturns("new")}</Link>
            </Button>
          ) : null}
          <ShippingModeBadge mode={shippingMode} />
        </div>
        {order.label ? (
          <OrderLabelPanel
            orderId={order.id}
            channel={order.channel}
            label={order.label}
            canDispatch={canLogisticsDispatch}
            timeZone={timeZone}
          />
        ) : null}
        {showShippingToggle ? (
          <form
            className="mt-3 space-y-2 rounded-md border p-3"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const mode = String(fd.get("shippingMode")) as ShippingMode;
              setError(null);
              startTransition(async () => {
                const res = await setOrderShippingModeAction({
                  orderId: order.id,
                  mode,
                  expectedUpdatedAt: order.updatedAt,
                });
                if (!res.ok) {
                  setError(message(res));
                  reportError(res);
                  return;
                }
                setNotice(t("statusSaved"));
                router.refresh();
              });
            }}
          >
            <fieldset disabled={pending} className="space-y-2">
              <Label htmlFor="order-ship-mode">{t("shippingMode")}</Label>
              <NativeSelect key={shippingMode} id="order-ship-mode" name="shippingMode" className="min-h-11" defaultValue={shippingMode}>
                <option value="marketplace_managed">{t("shippingModeManaged")}</option>
                <option value="self_ship">{t("shippingModeSelf")}</option>
              </NativeSelect>
              <Button type="submit" variant="outline" className="min-h-11 w-full">
                {t("applyStatus")}
              </Button>
            </fieldset>
          </form>
        ) : null}

        {order.uncheckedTaxNoteIds.length > 0 ? (
          <section aria-labelledby="order-tax-check" className="mt-4 space-y-2 rounded-md border border-amber-600/40 p-3">
            <h3 id="order-tax-check" className="text-sm font-medium text-amber-800 dark:text-amber-300">{t("taxCheckTitle")}</h3>
            <p className="text-xs text-muted-foreground">{t("taxCheckHint")}</p>
            {canOverrideTax ? (
              <Button type="button" variant="outline" className="min-h-11 w-full" disabled={pending} onClick={markTaxChecked}>
                {t("taxMarkChecked")}
              </Button>
            ) : null}
          </section>
        ) : null}

        <section className="mt-4 space-y-2">
          <h3 className="text-sm font-medium">{t("lines")}</h3>
          <ul className="divide-y rounded-md border text-sm">
            {order.items.map((line) => (
              <li key={line.id} className="space-y-1 px-3 py-2">
                <div className="flex justify-between gap-3">
                  <span>
                    <span className="font-mono tabular-nums">{line.sku ?? "—"}</span> · {line.name}
                  </span>
                  <span className="tabular-nums">{formatNumber(line.quantity, locale)}</span>
                </div>
                {line.components.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t("includesComponents", {
                      parts: line.components
                        .map((c) => {
                          const qty = formatNumber(c.qtyPerBundle, locale);
                          const base = `${qty}× ${c.sku}`;
                          const returned = Number(c.returnedQty) > 0;
                          if (!returned) return base;
                          return `${base} (${t("componentReturnProgress", {
                            returned: formatNumber(c.returnedQty, locale),
                            total: formatNumber(c.totalQty, locale),
                          })})`;
                        })
                        .join(", "),
                    })}
                  </p>
                ) : null}
                {canViewMoney ? (
                  <>
                    <p className="tabular-nums text-muted-foreground">
                      {formatMoney(line.unitPrice, order.currency, locale)} · {t("tax")} {formatMoney(line.taxAmount, order.currency, locale)} · {formatMoney(line.lineTotal, order.currency, locale)}
                    </p>
                    {line.taxRate !== null ? <LineTax code={line.taxCode} rate={line.taxRate} /> : null}
                    {line.taxNote ? (
                      <p className="break-words text-xs text-amber-800 dark:text-amber-300">
                        {line.taxNote.kind === "override" ? changedText(line.taxNote.reason) : tTax("usedDefault")}
                        {line.taxNote.checkedAt ? (
                          <span className="tabular-nums text-muted-foreground"> {tTax("checked", { date: formatDateTime(line.taxNote.checkedAt, locale, timeZone) })}</span>
                        ) : null}
                      </p>
                    ) : null}
                    {canChangeTax && !ratesMissing && line.itemKind !== "service" ? (
                      taxLine === line.lineNo ? (
                        <ErrorForm
                          form={taxFields}
                          noValidate
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!pending && taxChoice.taxCode) saveTax(line.lineNo);
                          }}
                        >
                        <fieldset disabled={pending} className="space-y-2 rounded-md border p-3">
                          <LineTaxSelect
                            id={`order-tax-${line.lineNo}`}
                            name={line.name}
                            field=""
                            reasonField="reason"
                            table={taxCodes}
                            value={taxChoice}
                            ownLabel={t("taxChangeCurrent")}
                            canSaveOnItem={canSaveTaxOnItem && line.productId !== null}
                            onChange={setTaxChoice}
                          />
                          <div className="flex flex-wrap gap-2">
                            <Button type="submit" className="min-h-11" disabled={!taxChoice.taxCode}>
                              {pending ? tCommon("saving") : t("taxSave")}
                            </Button>
                            <Button type="button" variant="outline" className="min-h-11" onClick={() => closeTax(line.lineNo)}>{tCommon("cancel")}</Button>
                          </div>
                        </fieldset>
                        </ErrorForm>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          id={`order-tax-change-${line.lineNo}`}
                          disabled={pending}
                          onClick={() => {
                            taxFields.clear();
                            focusNext(`order-tax-${line.lineNo}-code`);
                            setTaxChoice(NO_TAX_CHOICE);
                            setTaxLine(line.lineNo);
                          }}
                        >
                          {t("taxChange")}
                        </Button>
                      )
                    ) : null}
                  </>
                ) : (
                  <p className="tabular-nums text-muted-foreground">
                    {t("reserved")} {formatNumber(line.reservedQty, locale)} · {t("fulfilled")} {formatNumber(line.fulfilledQty, locale)}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {canChangeTax ? <SetUpRates table={taxCodes} /> : null}
          {canOverrideTax && order.taxState === "shipped" ? <p className="text-xs text-muted-foreground">{t("taxShippedHint")}</p> : null}
          {canOverrideTax && order.taxState === "invoiced" ? <p className="text-xs text-muted-foreground">{t(hasTaxInvoice(order) ? "taxInvoicedHint" : "taxChallanHint")}</p> : null}
        </section>

        {canOverrideTax && canViewMoney ? <OrderTransport order={order} settings={transport} table={taxCodes} canSaveOnItem={canSaveTaxOnItem} /> : null}

        <OrderBatches orderId={order.id} updatedAt={order.updatedAt} allocations={batchAllocations} canManage={canManage} onShelf={onShelf} />

        <section className="mt-4">
          <h3 className="text-sm font-medium">{t("timeline")}</h3>
          <ol className="mt-2 space-y-1 text-sm">
            {timeline.filter((step) => step.at).map((step) => (
              <li key={step.label} className="flex justify-between gap-3">
                <span>{step.label}</span>
                <time className="tabular-nums text-muted-foreground" dateTime={step.at ?? undefined}>
                  {formatDateTime(step.at, locale, timeZone)}
                </time>
              </li>
            ))}
          </ol>
        </section>

        {canViewMoney ? (
          <section className="mt-4 space-y-1 text-sm">
            <h3 className="font-medium">{t("paymentSummary")}</h3>
            <p className="flex justify-between tabular-nums"><span>{t("subtotal")}</span><span>{formatMoney(order.subtotal, order.currency, locale)}</span></p>
            <p className="flex justify-between tabular-nums"><span>{t("discount")}</span><span>{formatMoney(order.discountTotal, order.currency, locale)}</span></p>
            <p className="flex justify-between tabular-nums"><span>{t("tax")}</span><span>{formatMoney(order.taxTotal, order.currency, locale)}</span></p>
            <p className="flex justify-between font-medium tabular-nums"><span>{t("grandTotal")}</span><span>{formatMoney(order.grandTotal, order.currency, locale)}</span></p>
            {order.baseCurrency && order.baseCurrency !== order.currency ? (
              <p className="flex justify-between tabular-nums text-muted-foreground">
                <span>{t("baseTotal", { currency: order.baseCurrency })}</span>
                <span>{formatMoney(order.baseGrandTotal, order.baseCurrency, locale)}</span>
              </p>
            ) : null}
            <h4 className="pt-2 font-medium">{t("taxBreakdown")}</h4>
            <ul>
              {order.items.flatMap((line) => line.taxComponents ?? []).map((part, index) => (
                <li key={`${part.code}-${index}`} className="flex justify-between tabular-nums">
                  <span>{part.code} · {part.rate}</span>
                  <span>{formatMoney(part.amount, order.currency, locale)}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section className="mt-4 space-y-2">
          <h3 className="text-sm font-medium">{t(canViewMoney ? "linkedInvoices" : "documents")}</h3>
          {order.invoices.length === 0 ? (
            // Without the right to see amounts (warehouse) invoices are not readable, so an empty list says nothing.
            canViewMoney ? <p className="text-sm text-muted-foreground">{t("noInvoices")}</p> : null
          ) : (
            <ul className="divide-y rounded-md border text-sm">
              {order.invoices.map((invoice) => (
                <li key={invoice.id} className="flex items-center justify-between gap-2 px-3 py-2">
                  <span className="font-mono tabular-nums">{invoice.invoiceNumber}</span>
                  {canViewMoney ? (
                    <a className="inline-flex min-h-11 items-center underline" href={`/invoices/${invoice.id}/pdf?format=a4`} target="_blank" rel="noopener">
                      {t("printInvoice")}
                    </a>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {canIssue ? (
            <ErrorForm form={documentFields} onSubmit={onIssue} className="space-y-2 rounded-md border p-3">
              <fieldset disabled={pending} className="space-y-2">
                <div className="space-y-1.5">
                  <Label htmlFor="order-doc-type">{t("documentType")}</Label>
                  <NativeSelect id="order-doc-type" name="documentType" className="min-h-11" defaultValue="tax_invoice">
                    {DOCUMENT_TYPES.map((type) => <option key={type} value={type}>{t(`doc.${type}`)}</option>)}
                  </NativeSelect>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="order-doc-due">{t("dueDate")}</Label>
                  <Input id="order-doc-due" name="dueDate" type="date" className="min-h-11 tabular-nums" />
                </div>
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" name="overrideCredit" className="size-4" />
                  {t("overrideCredit")}
                </label>
                <Button type="submit" variant="outline" className="min-h-11 w-full">{t("issueDocument")}</Button>
              </fieldset>
            </ErrorForm>
          ) : null}
          {canDocuments ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" className="min-h-11" asChild>
                <a href={`/orders/${order.id}/documents/picklist`} target="_blank" rel="noopener">{t("picklist")}</a>
              </Button>
              <Button variant="outline" className="min-h-11" asChild>
                <a href={`/orders/${order.id}/documents/packing_slip`} target="_blank" rel="noopener">{t("packingSlip")}</a>
              </Button>
            </div>
          ) : null}
        </section>

        {orderRefunds && (orderRefunds.refunds.length > 0 || (orderRefunds.registers && /[1-9]/.test(orderRefunds.owedToBuyer))) ? (
          <section className="mt-4 space-y-2" aria-labelledby="order-refunds">
            <h3 id="order-refunds" className="text-sm font-medium">{tRefunds("title")}</h3>
            <p className="text-xs tabular-nums text-muted-foreground">{tRefunds("onInvoice", { number: orderRefunds.invoiceNumber })}</p>
            <RefundList refunds={orderRefunds.refunds} timeZone={timeZone} />
            {orderRefunds.registers && /[1-9]/.test(orderRefunds.owedToBuyer) ? (
              <RecordRefundForm id="order-refund" target={{ orderId: order.id, invoiceId: orderRefunds.invoiceId }} owed={orderRefunds.owedToBuyer} currency={orderRefunds.currency} registers={orderRefunds.registers} />
            ) : null}
          </section>
        ) : null}

        {ewayBills.map((bill) => (
          <EwayBillCard
            key={bill.invoiceId}
            invoiceId={bill.invoiceId}
            documentNumber={bill.invoiceNumber}
            need={bill.need}
            details={bill.details}
            timeZone={timeZone}
            canDownload={false}
          />
        ))}

        <p className="mt-4 text-sm text-muted-foreground">{formatAddress(order.shippingAddress) || t("noAddress")}</p>
        {order.notes ? <p className="mt-2 text-sm">{order.notes}</p> : null}

        {canScanPack && holdsBatches && !canManage ? (
          <Alert className="mt-4 space-y-2">
            <p>{t("scanPackHint")}</p>
            <ScanPackLink orderId={order.id} variant="default" className="w-full" />
          </Alert>
        ) : null}
        {allowed.length > 0 ? (
          <ErrorForm form={fields} onSubmit={onTransition} className="mt-4 space-y-3">
            <fieldset disabled={pending} className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="order-next">{t("moveTo")}</Label>
                <NativeSelect id="order-next" name="toStatus" className="min-h-11" defaultValue={allowed[0]}>
                  {allowed.map((status) => (
                    <option key={status} value={status}>{t(`status.${orderStatusKey(status)}`)}</option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="order-reason">{t("reason")}</Label>
                <Textarea id="order-reason" name="reason" className="min-h-11" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="order-condition">{t("returnCondition")}</Label>
                <NativeSelect id="order-condition" name="returnCondition" className="min-h-11" defaultValue="">
                  <option value="">{t("notRequired")}</option>
                  <option value="resellable">{t("resellable")}</option>
                  <option value="damaged">{t("damaged")}</option>
                </NativeSelect>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="order-carrier">{t("carrier")}</Label>
                  <Input id="order-carrier" name="carrier" className="min-h-11" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="order-tracking">{t("tracking")}</Label>
                  <Input id="order-tracking" name="trackingNumber" className="min-h-11 font-mono tabular-nums" />
                </div>
              </div>
              <Button type="submit" className="min-h-11 w-full">{pending ? tCommon("saving") : t("applyStatus")}</Button>
            </fieldset>
          </ErrorForm>
        ) : null}

        <div className="mt-6">{historySlot}</div>
      </SheetContent>
    </Sheet>
  );
}
