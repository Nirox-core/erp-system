"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { issueCreditNoteAction, recordPaymentAction, voidInvoiceAction } from "@/app/(dashboard)/invoices/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { LineTax } from "@/components/commerce/line-tax";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDate, formatMoney } from "@/lib/format";
import { channelKey } from "@/lib/i18n-keys";
import type { CashRefundRegisterDto, InvoiceDetail, InvoiceListItem } from "@/lib/orders/dto";
import { PAYMENT_METHODS } from "@/lib/orders/schemas";

const isZero = (value: string) => /^-?0+(\.0+)?$/.test(value);

/** An unpaid invoice that a credit note settled in full was credited, not paid. */
export function invoiceStatusKey(invoice: Pick<InvoiceListItem, "status" | "amountPaid" | "amountCredited">): "status.issued" {
  const credited = invoice.status === "paid" && isZero(invoice.amountPaid) && !isZero(invoice.amountCredited);
  return `status.${credited ? "credited" : invoice.status}` as "status.issued";
}

export function InvoiceDrawer({
  invoice,
  refundRegisters,
  canManage,
  historySlot,
  onClose,
}: {
  invoice: InvoiceDetail;
  refundRegisters: CashRefundRegisterDto[];
  canManage: boolean;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("invoices");
  const tChannels = useTranslations("channels");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [qty, setQty] = useState<Record<string, string>>({});
  // One key per operation and invoice: a lost response must never replay as a different operation.
  const keys = useRef(new Map<string, string>());
  // Only what was paid can be paid back, and only from a register counting the same currency.
  const refundable = !isZero(invoice.amountPaid) && invoice.amountPaid !== invoice.amountRefunded;
  const refundOptions = refundable ? refundRegisters.filter((r) => r.currency === invoice.currency) : [];
  // Preselected for all-cash bills only: with a split tender the cashier decides how much goes back in cash.
  const defaultRefundRegister =
    invoice.payments.length > 0 && invoice.payments.every((p) => p.method === "cash") && refundOptions.some((r) => r.id === invoice.posRegisterId) ? (invoice.posRegisterId ?? "") : "";
  const [confirmVoid, setConfirmVoid] = useState(false);
  function keyFor(operation: "void" | "credit" | "pay"): string {
    const id = `${operation}:${invoice.id}`;
    const existing = keys.current.get(id);
    if (existing) return existing;
    const next = newIdempotencyKey();
    keys.current.set(id, next);
    return next;
  }
  function settle(operation: "void" | "credit" | "pay") {
    keys.current.delete(`${operation}:${invoice.id}`);
    setError(null);
  }

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function voidInvoice(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    if (!confirmVoid) {
      setConfirmVoid(true);
      return;
    }
    startTransition(async () => {
      const result = await voidInvoiceAction({
        invoiceId: invoice.id,
        reason: String(fd.get("reason") ?? ""),
        idempotencyKey: keyFor("void"),
      });
      if (!result.ok) {
        fail(result);
        return;
      }
      settle("void");
      setConfirmVoid(false);
      setNotice(result.data.replayed ? t("replayed") : t("voided"));
      router.refresh();
    });
  }

  function credit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fd = new FormData(form);
    const lines = invoice.items
      .map((item) => ({ invoiceItemId: item.id, quantity: qty[item.id] ?? "" }))
      .filter((line) => line.quantity && !/^0+(\.0+)?$/.test(line.quantity));
    if (lines.length === 0) {
      setError(t("creditLinesRequired"));
      return;
    }
    startTransition(async () => {
      const result = await issueCreditNoteAction({
        invoiceId: invoice.id,
        lines,
        reason: String(fd.get("reason") ?? ""),
        restockCondition: (String(fd.get("restockCondition") ?? "") || null) as "resellable" | "damaged" | null,
        refundRegisterId: String(fd.get("refundRegisterId") ?? "") || null,
        idempotencyKey: keyFor("credit"),
      });
      if (!result.ok) {
        fail(result);
        return;
      }
      settle("credit");
      // Clear the entry so a second click cannot credit the same quantities again.
      setQty({});
      form.reset();
      setNotice(
        result.data.replayed
          ? t("replayed")
          : isZero(result.data.refundAmount)
            ? t("credited")
            : t("creditedWithRefund", { amount: formatMoney(result.data.refundAmount, invoice.currency, locale) })
      );
      router.refresh();
    });
  }

  function pay(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fd = new FormData(form);
    startTransition(async () => {
      const result = await recordPaymentAction({
        invoiceId: invoice.id,
        method: String(fd.get("method") ?? "bank_transfer") as "bank_transfer",
        amount: String(fd.get("amount") ?? ""),
        reference: String(fd.get("reference") ?? "") || null,
        idempotencyKey: keyFor("pay"),
      });
      if (!result.ok) {
        fail(result);
        return;
      }
      settle("pay");
      setNotice(result.data.replayed ? t("replayed") : t("paymentSaved"));
      form.reset();
      router.refresh();
    });
  }

  const share = t("shareBody", {
    number: invoice.invoiceNumber,
    total: formatMoney(invoice.grandTotal, invoice.currency, locale),
  });

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-8">
          <SheetTitle className="font-mono tabular-nums">{invoice.invoiceNumber}</SheetTitle>
          <SheetDescription>
            {invoice.channel ? tChannels(channelKey(invoice.channel)) : t(`source.${invoice.source === "marketplace" ? "marketplace" : "erp"}`)}
          </SheetDescription>
        </SheetHeader>
        <div className="mt-3 flex flex-wrap gap-2">
          <StatusBadge tone={invoice.status === "void" ? "danger" : invoice.status === "paid" ? "success" : "info"}>{t(invoiceStatusKey(invoice))}</StatusBadge>
          <StatusBadge tone="neutral">{t(`type.${invoice.invoiceType}` as "type.tax_invoice")}</StatusBadge>
        </div>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        {notice ? <Alert variant="success" className="mt-3">{notice}</Alert> : null}
        <ul className="mt-4 divide-y rounded-md border text-sm">
          {invoice.items.map((item) => (
            <li key={item.id} className="space-y-1 px-3 py-2">
              <div className="flex justify-between gap-2">
                <span><span className="font-mono tabular-nums">{item.sku ?? "—"}</span> · {item.description}</span>
                <span className="tabular-nums">{formatMoney(item.lineTotal, invoice.currency, locale)}</span>
              </div>
              <p className="tabular-nums text-muted-foreground">
                {item.quantity} × {formatMoney(item.unitPrice, invoice.currency, locale)} · {t("tax")} {formatMoney(item.taxAmount, invoice.currency, locale)}
              </p>
              <LineTax code={item.taxCode} rate={item.taxRate} />
              {canManage && invoice.status !== "void" ? (
                <Input
                  aria-label={t("creditQty")}
                  inputMode="decimal"
                  value={qty[item.id] ?? ""}
                  placeholder={t("creditQty")}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => setQty((current) => ({ ...current, [item.id]: e.target.value }))}
                />
              ) : null}
            </li>
          ))}
        </ul>
        <div className="mt-3 space-y-1 text-sm">
          <p className="flex justify-between tabular-nums"><span>{t("subtotal")}</span><span>{formatMoney(invoice.subtotal, invoice.currency, locale)}</span></p>
          <p className="flex justify-between tabular-nums"><span>{t("tax")}</span><span>{formatMoney(invoice.taxTotal, invoice.currency, locale)}</span></p>
          <p className="flex justify-between font-medium tabular-nums"><span>{t("grand")}</span><span>{formatMoney(invoice.grandTotal, invoice.currency, locale)}</span></p>
          {invoice.baseCurrency ? (
            <p className="flex justify-between tabular-nums text-muted-foreground">
              <span>{invoice.baseCurrency}</span>
              <span>{formatMoney(invoice.baseGrandTotal, invoice.baseCurrency, locale)}</span>
            </p>
          ) : null}
          {invoice.taxBreakdown.map((row) => (
            <p key={`${row.code}-${row.rate}`} className="flex justify-between tabular-nums text-muted-foreground">
              <span>{row.code} · {row.rate}</span>
              <span>{formatMoney(row.amount, invoice.currency, locale)}</span>
            </p>
          ))}
          {isZero(invoice.amountPaid) ? null : (
            <p className="flex justify-between tabular-nums text-muted-foreground"><span>{t("amountPaid")}</span><span>{formatMoney(invoice.amountPaid, invoice.currency, locale)}</span></p>
          )}
          {isZero(invoice.amountCredited) ? null : (
            <p className="flex justify-between tabular-nums text-muted-foreground"><span>{t("amountCredited")}</span><span>{formatMoney(invoice.amountCredited, invoice.currency, locale)}</span></p>
          )}
          {isZero(invoice.amountRefunded) ? null : (
            <p className="flex justify-between tabular-nums text-muted-foreground"><span>{t("amountRefunded")}</span><span>{formatMoney(invoice.amountRefunded, invoice.currency, locale)}</span></p>
          )}
          <p className="flex justify-between tabular-nums"><span>{t("balance")}</span><span>{formatMoney(invoice.balanceDue, invoice.currency, locale)}</span></p>
          {isZero(invoice.owedToBuyer) ? null : (
            <p className="flex justify-between font-medium tabular-nums"><span>{t("owedToBuyer")}</span><span>{formatMoney(invoice.owedToBuyer, invoice.currency, locale)}</span></p>
          )}
          <p className="tabular-nums text-muted-foreground">{t("due")} {formatDate(invoice.dueDate, locale, "UTC")}</p>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="outline" className="min-h-11" asChild>
            <a href={`/invoices/${invoice.id}/pdf?format=a4`} target="_blank" rel="noopener">{t("printA4")}</a>
          </Button>
          <Button variant="outline" className="min-h-11" asChild>
            <a href={`/invoices/${invoice.id}/pdf?format=thermal`} target="_blank" rel="noopener">{t("printThermal")}</a>
          </Button>
          <Button variant="outline" className="min-h-11" asChild>
            <a href={`https://wa.me/?text=${encodeURIComponent(share)}`} target="_blank" rel="noopener noreferrer">{t("shareWhatsapp")}</a>
          </Button>
          <Button variant="outline" className="min-h-11" asChild>
            <a href={`mailto:?subject=${encodeURIComponent(invoice.invoiceNumber)}&body=${encodeURIComponent(share)}`}>{t("shareEmail")}</a>
          </Button>
        </div>
        {invoice.payments.length > 0 ? (
          <ul className="mt-4 divide-y rounded-md border text-sm">
            {invoice.payments.map((payment) => (
              <li key={payment.id} className="flex justify-between px-3 py-2 tabular-nums">
                <span>{payment.receiptNumber ?? payment.method}</span>
                <span>{formatMoney(payment.amount, payment.currency, locale)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {invoice.creditNotes.length > 0 ? (
          <ul className="mt-4 space-y-2 text-sm">
            {invoice.creditNotes.map((note) => (
              <li key={note.id} className="flex items-center justify-between gap-2">
                <span className="font-mono tabular-nums">{note.creditNumber}</span>
                <a className="inline-flex min-h-11 items-center underline" href={`/invoices/credit-notes/${note.id}/pdf`} target="_blank" rel="noopener">{t("creditPdf")}</a>
              </li>
            ))}
          </ul>
        ) : null}
        {canManage && invoice.status !== "void" && invoice.status !== "paid" ? (
          <form onSubmit={pay} className="mt-4 grid gap-2 sm:grid-cols-2">
            <fieldset disabled={pending} className="contents">
              <NativeSelect name="method" aria-label={t("methodLabel")} className="min-h-11" defaultValue="bank_transfer">
                {PAYMENT_METHODS.map((method) => <option key={method} value={method}>{t(`method.${method}`)}</option>)}
              </NativeSelect>
              <Input name="amount" aria-label={t("amount")} required inputMode="decimal" className="min-h-11 tabular-nums" />
              <Input name="reference" aria-label={t("reference")} className="min-h-11 sm:col-span-2" />
              <Button type="submit" className="min-h-11 sm:col-span-2">{t("recordPayment")}</Button>
            </fieldset>
          </form>
        ) : null}
        {canManage && invoice.status !== "void" ? (
          <form onSubmit={credit} className="mt-4 space-y-2">
            <fieldset disabled={pending} className="space-y-2">
              <Label htmlFor="cn-reason">{t("creditReason")}</Label>
              <Input id="cn-reason" name="reason" required className="min-h-11" />
              <NativeSelect name="restockCondition" aria-label={t("restock")} className="min-h-11" defaultValue="">
                <option value="">{t("noRestock")}</option>
                <option value="resellable">{t("resellable")}</option>
                <option value="damaged">{t("damaged")}</option>
              </NativeSelect>
              {refundOptions.length > 0 ? (
                <div className="space-y-1">
                  <Label htmlFor="cn-refund">{t("cashRefund")}</Label>
                  <NativeSelect id="cn-refund" name="refundRegisterId" className="min-h-11" defaultValue={defaultRefundRegister} aria-describedby="cn-refund-hint">
                    <option value="">{t("noCashRefund")}</option>
                    {refundOptions.map((r) => (
                      <option key={r.id} value={r.id}>{t("refundFrom", { register: `${r.code} · ${r.name}` })}</option>
                    ))}
                  </NativeSelect>
                  <p id="cn-refund-hint" className="text-xs text-muted-foreground">{t("cashRefundHint")}</p>
                </div>
              ) : null}
              <Button type="submit" variant="outline" className="min-h-11 w-full">{t("issueCredit")}</Button>
            </fieldset>
          </form>
        ) : null}
        {canManage && invoice.status !== "void" ? (
          <form onSubmit={voidInvoice} className="mt-4 space-y-2">
            <fieldset disabled={pending} className="space-y-2">
              <Label htmlFor="void-reason">{t("voidReason")}</Label>
              <Input id="void-reason" name="reason" required minLength={3} className="min-h-11" />
              <Button type="submit" variant="destructive" className="min-h-11 w-full">{confirmVoid ? t("confirmVoid") : t("void")}</Button>
            </fieldset>
          </form>
        ) : null}
        <div className="mt-6">{historySlot}</div>
      </SheetContent>
    </Sheet>
  );
}
