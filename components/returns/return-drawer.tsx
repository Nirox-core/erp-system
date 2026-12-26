"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { closeReturnRequestAction } from "@/app/(dashboard)/returns/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { channelKey } from "@/lib/i18n-keys";
import type { ReturnDetail } from "@/lib/returns/dto";

import { ClaimSection } from "./claim-section";
import { ReceiveForm, type ShippedBatch } from "./receive-form";
import { RecordRefundForm, RefundList } from "./refund-form";
import { ResolveForm, type ResolveOptions } from "./resolve-form";
import { ReturnStatusBadge } from "./return-badges";
import { useReturnsMessage } from "./use-returns-message";

/** Orders whose invoice this workspace writes; a marketplace writes its own. */
const INVOICED_HERE = ["manual", "crm_direct", "b2b_wholesale"];

export type ReturnDrawerProps = {
  detail: ReturnDetail;
  /** null for roles that may not grade. */
  receive: { batches: ShippedBatch[]; today: string } | null;
  /** null for roles that may not refund, exchange, claim or close. */
  resolve: (ResolveOptions & { /** Still to be paid back after a refund resolution. */ stillOwed: string }) | null;
  timeZone: string;
  historySlot: React.ReactNode;
  onClose: () => void;
};

export function ReturnDrawer({ detail, receive, resolve, timeZone, historySlot, onClose }: ReturnDrawerProps) {
  const t = useTranslations("returns");
  const tRefunds = useTranslations("refunds");
  const tChannels = useTranslations("channels");
  const locale = useLocale();
  const [notice, setNotice] = useState<string | null>(null);
  const { money, status } = detail;
  const openForGoods = status === "requested" || status === "received";
  const facts: [string, React.ReactNode][] = [
    [t("reason"), detail.reason],
    ...(detail.notes ? [[t("notes"), detail.notes] as [string, string]] : []),
    [t("detail.location"), detail.warehouseCode ?? "—"],
    ...(detail.decisionReason ? [[t("detail.decision"), detail.decisionReason] as [string, string]] : []),
  ];

  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle className="font-mono tabular-nums">{detail.returnNumber}</SheetTitle>
          <SheetDescription>
            {[detail.channel ? tChannels(channelKey(detail.channel)) : null, detail.customerName, formatDate(detail.createdAt, locale, timeZone)].filter(Boolean).join(" · ")}
          </SheetDescription>
        </SheetHeader>
        {/* A new try starts without the answer of the last one. */}
        <div className="mt-4 space-y-4" onSubmitCapture={() => setNotice(null)}>
          <div className="flex flex-wrap items-center gap-2">
            <ReturnStatusBadge status={status} />
            <StatusBadge tone="neutral">{t(`source.${detail.source}`)}</StatusBadge>
            {detail.resolution ? <StatusBadge tone="info">{t(`resolution.${detail.resolution}`)}</StatusBadge> : null}
          </div>
          {notice ? <Alert variant="success" className="tabular-nums">{notice}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="min-h-11" asChild>
              <Link href={`/orders?orderId=${detail.orderId}`}>{t("detail.openOrder")} <span className="font-mono tabular-nums">{detail.orderRef}</span></Link>
            </Button>
            {resolve && money?.quote ? (
              <Button variant="outline" className="min-h-11 tabular-nums" asChild>
                <Link href={`/invoices?invoiceId=${money.quote.invoiceId}`}>{t("detail.openInvoice", { number: money.quote.invoiceNumber })}</Link>
              </Button>
            ) : null}
          </div>
          <dl className="space-y-1 text-sm">
            {facts.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3"><dt className="shrink-0 text-muted-foreground">{label}</dt><dd className="min-w-0 break-words text-right">{value}</dd></div>
            ))}
            {detail.replacementOrderId ? (
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted-foreground">{t("detail.replacement")}</dt>
                <dd><Link className="inline-flex min-h-11 items-center font-mono tabular-nums underline" href={`/orders?orderId=${detail.replacementOrderId}`}>{detail.replacementOrderNumber ?? "—"}</Link></dd>
              </div>
            ) : null}
          </dl>

          <section className="space-y-2" aria-label={t("detail.items")}>
            <h3 className="text-sm font-medium">{t("detail.items")}</h3>
            <ul className="divide-y rounded-md border text-sm">
              {detail.items.map((i) => (
                <li key={i.id} className="space-y-1 px-3 py-2">
                  <p><span className="break-all font-mono tabular-nums">{i.sku ?? "—"}</span> · {i.name}</p>
                  {i.comboName ? <p className="text-xs text-muted-foreground">{t("create.partOf", { combo: i.comboName })}</p> : null}
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {t("detail.requested")} {formatNumber(i.requestedQty, locale)} · {t("detail.good")} {formatNumber(i.receivedGoodQty, locale)} · {t("detail.damaged")} {formatNumber(i.receivedDamagedQty, locale)}
                    {openForGoods ? ` · ${t("detail.remaining")} ${formatNumber(i.remainingQty, locale)}` : ""}
                  </p>
                  {i.batchNumber ? <p className="text-xs tabular-nums text-muted-foreground">{t("detail.batch", { number: i.batchNumber, date: formatDate(i.expiryDate, locale, "UTC") })}</p> : null}
                  {money?.unitRefundAmounts[i.id] ? <p className="text-xs tabular-nums">{t("detail.refundPerUnit")}: {formatMoney(money.unitRefundAmounts[i.id]!, money.currency, locale)}</p> : null}
                </li>
              ))}
            </ul>
          </section>

          {resolve && openForGoods && money && !money.quote && INVOICED_HERE.includes(detail.channel ?? "") ? <Alert>{t("resolve.invoiceFirst")}</Alert> : null}
          {receive && openForGoods ? <ReceiveForm detail={detail} batches={receive.batches} today={receive.today} onSaved={setNotice} /> : null}
          {resolve && money && status === "inspected" ? <ResolveForm detail={detail} money={money} options={resolve} onSaved={setNotice} /> : null}
          {money?.claim ? <ClaimSection claim={money.claim} canManage={resolve !== null} timeZone={timeZone} onSaved={setNotice} /> : null}

          {money && (money.creditNote || money.refunds.length > 0) ? (
            <section className="space-y-2" aria-label={tRefunds("title")}>
              <h3 className="text-sm font-medium">{tRefunds("title")}</h3>
              {money.creditNote ? (
                <p className="flex justify-between gap-3 text-sm tabular-nums"><span>{t("detail.creditNote")} <span className="font-mono">{money.creditNote.creditNumber}</span></span><span>{formatMoney(money.creditNote.amount, money.currency, locale)}</span></p>
              ) : null}
              <RefundList refunds={money.refunds} timeZone={timeZone} />
              {resolve && /[1-9]/.test(resolve.stillOwed) ? (
                <RecordRefundForm id="return-refund" target={{ returnRequestId: detail.id }} owed={resolve.stillOwed} currency={money.currency} registers={resolve.registers} />
              ) : null}
            </section>
          ) : null}

          {resolve && (openForGoods || status === "inspected") ? <CloseForm key={status} detail={detail} onSaved={setNotice} /> : null}
          {historySlot}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function CloseForm({ detail, onSaved }: { detail: ReturnDetail; onSaved: (notice: string) => void }) {
  const t = useTranslations("returns.close");
  const router = useRouter();
  const message = useReturnsMessage();
  const fieldMessages = useFieldMessages();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
  const call = useActionCall(setError);
  const key = useRef(newIdempotencyKey());
  // Once goods arrived it can only be rejected.
  const decisions = detail.status === "requested" ? (["cancelled", "rejected"] as const) : (["rejected"] as const);

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setError(null);
    setFieldErrors({});
    startTransition(async () => {
      const res = await call(() => closeReturnRequestAction({
        returnRequestId: detail.id,
        expectedUpdatedAt: detail.updatedAt,
        decision: fd.get("decision") === "cancelled" ? "cancelled" : "rejected",
        reason: String(fd.get("reason") ?? ""),
        idempotencyKey: key.current,
      }));
      if (!res) return;
      if (!res.ok) {
        setError(message(res));
        setFieldErrors(res.fieldErrors ?? {});
        if (res.error === "stale") router.refresh();
        return;
      }
      key.current = newIdempotencyKey();
      onSaved(t("saved"));
      router.refresh();
    });
  }

  return (
    <form onSubmit={submit} noValidate aria-label={t("title")} className="space-y-3 rounded-md border p-3">
      <h3 className="text-sm font-medium">{t("title")}</h3>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor="close-decision">{t("decision")}</Label>
          <NativeSelect id="close-decision" name="decision" className="min-h-11" defaultValue={decisions[0]}>
            {decisions.map((d) => <option key={d} value={d}>{t(d)}</option>)}
          </NativeSelect>
          {detail.status === "requested" ? null : <p className="text-xs text-muted-foreground">{t("rejectedStock")}</p>}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="close-reason">{t("reason")}</Label>
          <Input id="close-reason" name="reason" maxLength={300} autoComplete="off" className="min-h-11" aria-invalid={Boolean(fieldErrors.reason)} aria-describedby="close-reason-error" />
          <FieldError id="close-reason-error" messages={fieldMessages(fieldErrors.reason)} />
        </div>
        <Button type="submit" variant="outline" className="min-h-11 w-full cursor-pointer text-destructive">{t("submit")}</Button>
      </fieldset>
    </form>
  );
}
