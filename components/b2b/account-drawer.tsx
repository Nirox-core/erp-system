"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { createB2bAccountAction, deleteB2bAccountAction, updateB2bAccountAction } from "@/app/(dashboard)/b2b/actions";
import type { ProductSearchHit } from "@/app/(dashboard)/catalog/actions";
import { issueInvoiceAction, recordPaymentAction } from "@/app/(dashboard)/invoices/actions";
import { createOrderAction } from "@/app/(dashboard)/orders/actions";
import { AddressFields, readAddress } from "@/components/commerce/address-fields";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { invoiceIsOverdue } from "@/components/orders/urgency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { WarehouseDTO } from "@/lib/catalog/dto";
import type { ActionFailure } from "@/lib/db/errors";
import { formatMoney } from "@/lib/format";
import { formatUnits, isPlainDecimal, parseUnits } from "@/lib/money/decimal";
import type { B2bAccountDto, InvoiceListItem } from "@/lib/orders/dto";
import { CREDIT_TERMS, DOCUMENT_TYPES, PAYMENT_METHODS, TAX_ID_TYPES } from "@/lib/orders/schemas";

type Draft = { productId: string; sku: string; name: string; quantity: string; unitPrice: string };

export function AccountDrawer({
  mode,
  account,
  invoices,
  today,
  warehouses,
  canManage,
  canInvoice,
  baseCurrency,
  historySlot,
  onClose,
}: {
  mode: "create" | "edit";
  account: B2bAccountDto | null;
  invoices: InvoiceListItem[];
  today: string;
  warehouses: WarehouseDTO[];
  canManage: boolean;
  canInvoice: boolean;
  /** Credit limit and outstanding are kept in the tenant base currency. */
  baseCurrency: string | null;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("b2b");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lines, setLines] = useState<Draft[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // An order that was saved while its document failed: retries issue the document only.
  const [savedOrder, setSavedOrder] = useState<{ id: string; number: string } | null>(null);
  const orderKey = useRef(newIdempotencyKey());
  const invoiceKey = useRef(newIdempotencyKey());
  const payKeys = useRef(new Map<string, string>());
  const currency = account?.currency ?? baseCurrency;
  const foreignCurrency = !!account?.currency && account.currency !== baseCurrency;

  // Draft prices are in the previous currency once the account currency changes.
  useEffect(() => {
    setLines((current) => current.map((line) => ({ ...line, unitPrice: "" })));
  }, [currency]);

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function onSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    const body = accountBody(fd);
    setError(null);
    startTransition(async () => {
      const result = mode === "create" || !account
        ? await createB2bAccountAction(body)
        : await updateB2bAccountAction({ ...body, accountId: account.id, expectedUpdatedAt: account.updatedAt });
      if (!result.ok) {
        fail(result);
        return;
      }
      setNotice(t("saved"));
      router.push(`/b2b?accountId=${result.data.accountId}`);
      router.refresh();
    });
  }

  function onDelete() {
    if (!account || !confirmDelete) return;
    startTransition(async () => {
      const result = await deleteB2bAccountAction({ accountId: account.id, expectedUpdatedAt: account.updatedAt });
      if (!result.ok) {
        fail(result);
        return;
      }
      router.push("/b2b");
      router.refresh();
    });
  }

  function issue(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!account || (lines.length === 0 && !savedOrder)) {
      setError(t("lineRequired"));
      return;
    }
    const fd = new FormData(event.currentTarget);
    const documentType = String(fd.get("documentType") ?? "tax_invoice") as "tax_invoice" | "proforma" | "delivery_challan";
    setError(null);
    startTransition(async () => {
      let order = savedOrder;
      if (!order) {
        const created = await createOrderAction({
          channel: "b2b_wholesale",
          warehouseId: String(fd.get("warehouseId") ?? ""),
          b2bAccountId: account.id,
          paymentType: "credit",
          customer: { name: account.name, phone: account.phone, email: account.email, taxId: account.taxId },
          billingAddress: account.billingAddress,
          shippingAddress: account.shippingAddress,
          placeOfSupply: account.placeOfSupply,
          currency: account.currency ?? undefined,
          taxProfileId: null,
          slaDueAt: null,
          reverseCharge: false,
          notes: null,
          // A proforma is a price offer: it must not reserve stock.
          confirm: documentType !== "proforma",
          lines: lines.map((line) => ({
            productId: line.productId,
            quantity: line.quantity,
            unitPrice: line.unitPrice || undefined,
            description: null,
            hsnSac: null,
            taxCode: null,
          })),
          idempotencyKey: orderKey.current,
        });
        if (!created.ok) {
          fail(created);
          return;
        }
        order = { id: created.data.orderId, number: created.data.orderNumber };
      }
      const issued = await issueInvoiceAction({
        orderId: order.id,
        documentType,
        dueDate: String(fd.get("dueDate") ?? "") || null,
        overrideCredit: fd.get("overrideCredit") === "on",
        notes: null,
        idempotencyKey: invoiceKey.current,
      });
      if (!issued.ok) {
        setSavedOrder(order);
        setNotice(t("orderSavedInvoiceFailed", { number: order.number }));
        fail(issued);
        return;
      }
      orderKey.current = newIdempotencyKey();
      invoiceKey.current = newIdempotencyKey();
      setSavedOrder(null);
      setLines([]);
      setNotice(issued.data.replayed ? t("replayed") : t("issued", { number: issued.data.invoiceNumber }));
      router.refresh();
    });
  }

  function pay(invoiceId: string, event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fd = new FormData(form);
    const paymentKey = payKeys.current.get(invoiceId) ?? newIdempotencyKey();
    payKeys.current.set(invoiceId, paymentKey);
    startTransition(async () => {
      const result = await recordPaymentAction({
        invoiceId,
        method: String(fd.get("method") ?? "bank_transfer") as "cash" | "upi" | "card" | "bank_transfer" | "cheque" | "other",
        amount: String(fd.get("amount") ?? ""),
        reference: String(fd.get("reference") ?? "") || null,
        idempotencyKey: paymentKey,
      });
      if (!result.ok) {
        fail(result);
        return;
      }
      payKeys.current.delete(invoiceId);
      setNotice(result.data.replayed ? t("replayed") : t("paymentSaved"));
      form.reset();
      router.refresh();
    });
  }

  function addHit(hit: ProductSearchHit) {
    setLines((current) => {
      if (current.some((line) => line.productId === hit.id)) {
        return current.map((line) =>
          line.productId === hit.id && isPlainDecimal(line.quantity)
            ? { ...line, quantity: formatUnits(parseUnits(line.quantity) + parseUnits("1")) }
            : line
        );
      }
      const unitPrice = foreignCurrency ? "" : (hit.sellingPrice ?? "");
      return [...current, { productId: hit.id, sku: hit.sku, name: hit.name, quantity: "1", unitPrice }];
    });
  }

  function patchDraft(productId: string, patch: Partial<Draft>) {
    setLines((current) => current.map((item) => (item.productId === productId ? { ...item, ...patch } : item)));
  }

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-8">
          <SheetTitle>{mode === "create" ? t("createTitle") : account?.name}</SheetTitle>
          <SheetDescription>{t("drawerHint")}</SheetDescription>
        </SheetHeader>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        {notice ? <Alert variant="success" className="mt-3">{notice}</Alert> : null}
        {account?.creditWarning ? <Alert className="mt-3">{t("creditWarning")}</Alert> : null}
        {account ? (
          <p className="mt-3 flex justify-between text-sm tabular-nums">
            <span>{t("outstanding")}</span>
            <span>{formatMoney(account.outstanding, baseCurrency, locale)} / {formatMoney(account.creditLimit, baseCurrency, locale)}</span>
          </p>
        ) : null}

        {account && !canManage ? (
          <dl className="mt-4 grid grid-cols-2 gap-2 text-sm">
            {([[t("legalName"), account.legalName], [t("taxId"), account.taxId], [t("email"), account.email], [t("phone"), account.phone], [t("currency"), currency], [t("creditTerms"), t(`terms.${account.creditTerms}` as "terms.net_30")]] as const).map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="break-words">{value || "—"}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {canManage ? (
          <form onSubmit={onSave} className="mt-4 space-y-3">
            <fieldset disabled={pending} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id="b2b-name" name="name" label={t("name")} defaultValue={account?.name} required />
                <Field id="b2b-legal" name="legalName" label={t("legalName")} defaultValue={account?.legalName} />
                <Field id="b2b-tax" name="taxId" label={t("taxId")} defaultValue={account?.taxId} mono />
                <div className="space-y-1.5">
                  <Label htmlFor="b2b-tax-type">{t("taxIdType")}</Label>
                  <NativeSelect id="b2b-tax-type" name="taxIdType" className="min-h-11" defaultValue={account?.taxIdType ?? ""}>
                    <option value="">{t("none")}</option>
                    {TAX_ID_TYPES.map((type) => <option key={type} value={type}>{t(`taxType.${type}`)}</option>)}
                  </NativeSelect>
                </div>
                <Field id="b2b-email" name="email" label={t("email")} defaultValue={account?.email} />
                <Field id="b2b-phone" name="phone" label={t("phone")} defaultValue={account?.phone} />
                <Field id="b2b-limit" name="creditLimit" label={t("creditLimit")} defaultValue={account?.creditLimit} />
                <div className="space-y-1.5">
                  <Label htmlFor="b2b-terms">{t("creditTerms")}</Label>
                  <NativeSelect id="b2b-terms" name="creditTerms" className="min-h-11" defaultValue={account?.creditTerms ?? "due_on_receipt"}>
                    {CREDIT_TERMS.map((term) => <option key={term} value={term}>{t(`terms.${term}`)}</option>)}
                  </NativeSelect>
                </div>
                <Field id="b2b-currency" name="currency" label={t("currency")} defaultValue={account?.currency} mono />
                <Field id="b2b-country" name="countryCode" label={t("country")} defaultValue={account?.countryCode} mono />
                <Field id="b2b-supply" name="placeOfSupply" label={t("placeOfSupply")} defaultValue={account?.placeOfSupply} mono />
                <Field id="b2b-tier" name="wholesaleTier" label={t("tier")} defaultValue={account?.wholesaleTier} />
              </div>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" name="creditHold" defaultChecked={account?.creditHold} className="size-4" />
                {t("creditHold")}
              </label>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" name="taxExempt" defaultChecked={account?.taxExempt} className="size-4" />
                {t("taxExempt")}
              </label>
              <AddressFields prefix="billing" legend={t("billing")} defaults={account?.billingAddress} />
              <AddressFields prefix="shipping" legend={t("shipping")} defaults={account?.shippingAddress} />
              <div className="space-y-1.5">
                <Label htmlFor="b2b-notes">{t("notes")}</Label>
                <Textarea id="b2b-notes" name="notes" defaultValue={account?.notes ?? ""} />
              </div>
              <Button type="submit" className="min-h-11 w-full">{pending ? tCommon("saving") : tCommon("save")}</Button>
            </fieldset>
          </form>
        ) : null}

        {account && canManage ? (
          <div className="mt-4 space-y-2 rounded-md border p-3">
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={confirmDelete} onChange={(e) => setConfirmDelete(e.target.checked)} className="size-4" />
              {t("confirmDelete")}
            </label>
            <Button type="button" variant="destructive" className="min-h-11" disabled={!confirmDelete || pending} onClick={onDelete}>{t("delete")}</Button>
          </div>
        ) : null}

        {account ? (
          <section className="mt-4 space-y-2">
            <h3 className="text-sm font-medium">{t("openInvoices")}</h3>
            <ul className="divide-y rounded-md border text-sm">
              {invoices.map((invoice) => (
                <li key={invoice.id} className="space-y-2 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono tabular-nums">{invoice.invoiceNumber}</span>
                    <span className="tabular-nums">{formatMoney(invoice.balanceDue, invoice.currency, locale)}</span>
                    {invoiceIsOverdue(invoice, today) ? <StatusBadge tone="danger">{t("overdue")}</StatusBadge> : null}
                  </div>
                  {canInvoice && invoice.invoiceType === "tax_invoice" && invoice.status !== "void" && invoice.status !== "paid" ? (
                    <form className="grid gap-2 sm:grid-cols-4" onSubmit={(event) => pay(invoice.id, event)}>
                      <fieldset disabled={pending} className="contents">
                        <NativeSelect name="method" aria-label={t("methodLabel")} className="min-h-11" defaultValue="bank_transfer">
                          {PAYMENT_METHODS.map((method) => <option key={method} value={method}>{t(`method.${method}`)}</option>)}
                        </NativeSelect>
                        <Input name="amount" aria-label={t("amount")} inputMode="decimal" required className="min-h-11 tabular-nums" />
                        <Input name="reference" aria-label={t("reference")} className="min-h-11" />
                        <Button type="submit" className="min-h-11">{t("recordPayment")}</Button>
                      </fieldset>
                    </form>
                  ) : null}
                </li>
              ))}
              {invoices.length === 0 ? <li className="px-3 py-3 text-muted-foreground">{t("noInvoices")}</li> : null}
            </ul>
          </section>
        ) : null}

        {account && canInvoice ? (
          <form onSubmit={issue} className="mt-4 space-y-3 rounded-md border p-3">
            <fieldset disabled={pending} className="space-y-3">
              <h3 className="text-sm font-medium">{t("documents")}</h3>
              {savedOrder ? (
                <p className="text-sm">
                  <a className="inline-flex min-h-11 items-center underline" href={`/orders?orderId=${savedOrder.id}`}>{savedOrder.number}</a>
                </p>
              ) : (
                <>
                  <SkuCombobox label={t("addSku")} warehouseId={warehouses[0]?.id} onPick={addHit} />
                  <ul className="divide-y text-sm">
                    {lines.map((line) => (
                      <li key={line.productId} className="space-y-1 py-2">
                        <span className="block break-all font-mono tabular-nums">{line.sku}</span>
                        <div className="grid grid-cols-[1fr_1fr_auto] gap-2">
                          <Input aria-label={t("qty")} value={line.quantity} inputMode="decimal" className="min-h-11 tabular-nums" onChange={(e) => patchDraft(line.productId, { quantity: e.target.value })} />
                          <Input aria-label={t("unitPrice")} placeholder={t("unitPrice")} value={line.unitPrice} inputMode="decimal" className="min-h-11 tabular-nums" onChange={(e) => patchDraft(line.productId, { unitPrice: e.target.value })} />
                          <Button type="button" variant="ghost" className="min-h-11" onClick={() => setLines((current) => current.filter((item) => item.productId !== line.productId))}>{tCommon("remove")}</Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <NativeSelect name="warehouseId" aria-label={t("warehouse")} className="min-h-11" defaultValue={warehouses[0]?.id}>
                {warehouses.map((warehouse) => <option key={warehouse.id} value={warehouse.id}>{warehouse.name}</option>)}
              </NativeSelect>
              <NativeSelect name="documentType" aria-label={t("documentType")} className="min-h-11" defaultValue="proforma">
                {DOCUMENT_TYPES.map((type) => <option key={type} value={type}>{t(`doc.${type}`)}</option>)}
              </NativeSelect>
              <Input name="dueDate" type="date" aria-label={t("dueDate")} className="min-h-11 tabular-nums" />
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" name="overrideCredit" className="size-4" />
                {t("overrideCredit")}
              </label>
              <Button type="submit" className="min-h-11 w-full">{t("issueDocument")}</Button>
            </fieldset>
          </form>
        ) : null}
        <div className="mt-6">{historySlot}</div>
      </SheetContent>
    </Sheet>
  );
}

function Field({
  id,
  name,
  label,
  defaultValue,
  required,
  mono,
}: {
  id: string;
  name: string;
  label: string;
  defaultValue?: string | null;
  required?: boolean;
  mono?: boolean;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={name} defaultValue={defaultValue ?? ""} required={required} className={`min-h-11 ${mono ? "font-mono uppercase tabular-nums" : ""}`} />
    </div>
  );
}

function accountBody(fd: FormData) {
  const text = (key: string) => {
    const value = String(fd.get(key) ?? "").trim();
    return value ? value : null;
  };
  return {
    name: String(fd.get("name") ?? ""),
    legalName: text("legalName"),
    taxId: text("taxId"),
    taxIdType: (text("taxIdType") ?? undefined) as "gstin" | "vat" | "trn" | "ein" | "abn" | "gst_hst" | "other" | null,
    email: text("email"),
    phone: text("phone"),
    billingAddress: readAddress(fd, "billing"),
    shippingAddress: readAddress(fd, "shipping"),
    countryCode: text("countryCode"),
    placeOfSupply: text("placeOfSupply"),
    currency: text("currency"),
    creditLimit: text("creditLimit"),
    creditTerms: String(fd.get("creditTerms") ?? "due_on_receipt") as "due_on_receipt" | "net_7" | "net_15" | "net_30" | "net_45" | "net_60" | "net_90",
    creditHold: fd.get("creditHold") === "on",
    wholesaleTier: text("wholesaleTier"),
    taxExempt: fd.get("taxExempt") === "on",
    notes: text("notes"),
  };
}
