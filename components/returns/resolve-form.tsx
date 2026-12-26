"use client";

import { X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { resolveReturnRequestAction } from "@/app/(dashboard)/returns/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { SkuCombobox } from "@/components/commerce/sku-combobox";
import { useActionCall } from "@/components/settings/use-action-call";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { formatMoney, formatNumber } from "@/lib/format";
import { unitsOrNull } from "@/lib/inventory/batch-rows";
import { formatUnits, parseUnits } from "@/lib/money/decimal";
import type { CashRefundRegisterDto } from "@/lib/orders/dto";
import type { ReturnDetail, ReturnMoney, ReturnResolveResult } from "@/lib/returns/dto";
import type { ReturnResolution, ReturnResolveInput } from "@/lib/returns/schemas";
import { cn } from "@/lib/utils";

import { EMPTY_REFUND, RefundFields, refundGaps, refundPayload } from "./refund-form";
import { useMoneyFieldMessages, useReturnsMessage } from "./use-returns-message";

export type ResolveOptions = {
  registers: CashRefundRegisterDto[];
  warehouses: { id: string; code: string; name: string }[];
  /** Credit notes already issued on the order's invoice. */
  creditNotes: { id: string; creditNumber: string }[];
};
const isPositive = (v: string) => /[1-9]/.test(v);
type Line = { productId: string; sku: string; name: string; quantity: string };

/** Managers only. Amounts shown come from Postgres, and Postgres works them out again when the return is resolved. */
export function ResolveForm({ detail, money, options, onSaved }: { detail: ReturnDetail; money: ReturnMoney; options: ResolveOptions; onSaved: (notice: string) => void }) {
  const t = useTranslations("returns.resolve");
  const tReturns = useTranslations("returns");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useReturnsMessage();
  const fieldMessages = useFieldMessages();
  const moneyMessages = useMoneyFieldMessages();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[] | undefined>>({});
  const call = useActionCall(setError);
  const key = useRef(newIdempotencyKey());

  const marketplace = detail.source === "marketplace";
  const cameBack = isPositive(detail.unitsReceived);
  const choices: ReturnResolution[] = [...(cameBack ? (["refund", "exchange"] as const) : []), ...(marketplace ? (["marketplace_claim"] as const) : [])];
  const [kind, setKind] = useState<ReturnResolution | null>(choices[0] ?? null);

  const { quote, currency } = money;
  const [refund, setRefund] = useState(EMPTY_REFUND);
  const [creditNoteId, setCreditNoteId] = useState("");
  // Without an invoice only a marketplace order can be closed as refunded: the marketplace pays its own buyer.
  const refundBlocked = !quote && !marketplace;
  const showPayment = quote !== null && (isPositive(quote.refundDue) || creditNoteId !== "");

  const [other, setOther] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [warehouseId, setWarehouseId] = useState(detail.warehouseId);

  if (!kind) return <Alert>{t("nothingBack")}</Alert>;

  function switchTo(next: ReturnResolution) {
    setKind(next);
    setError(null);
    setFieldErrors({});
  }

  function buildInput(fd: FormData): ReturnResolveInput | null {
    const base = { returnRequestId: detail.id, expectedUpdatedAt: detail.updatedAt, idempotencyKey: key.current };
    const text = (name: string) => String(fd.get(name) ?? "").trim();
    if (kind === "refund") {
      if (!quote) return { ...base, resolution: "refund" };
      const payment = refundPayload(refund);
      // With a chosen credit note the amount due is only known on the server, so the method is not forced here.
      const gaps = isPositive(quote.refundDue) || payment.method ? refundGaps(refund) : {};
      if (showPayment && creditNoteId === "" && Object.keys(gaps).length > 0) {
        setFieldErrors(gaps);
        return null;
      }
      return { ...base, resolution: "refund", creditNoteId: creditNoteId || null, ...(showPayment && payment.method ? payment : {}) };
    }
    if (kind === "exchange") {
      if (!other) return { ...base, resolution: "exchange", warehouseId };
      // Said out loud: a line left out would close the return with the wrong goods.
      const empty = lines.find((l) => (unitsOrNull(l.quantity) ?? BigInt(0)) <= BigInt(0));
      if (empty) {
        setError(t("lineQuantity", { sku: empty.sku }));
        return null;
      }
      const picked = lines.map((l) => ({ productId: l.productId, quantity: l.quantity.trim() }));
      if (picked.length === 0) {
        setError(t("needProduct"));
        return null;
      }
      return { ...base, resolution: "exchange", warehouseId, lines: picked };
    }
    return { ...base, resolution: "marketplace_claim", claimedAmount: text("claimedAmount"), claimReference: text("claimReference") || null, evidenceNotes: text("evidenceNotes") || null };
  }

  function noticeFor(r: ReturnResolveResult): string {
    if (r.resolution === "exchange") return t("exchanged", { number: r.replacementOrderNumber ?? "" });
    if (r.resolution === "marketplace_claim") return t("claimed");
    if (!r.creditNumber) return t("closedNoMoney");
    return r.refund ? t("refundedPaid", { number: r.creditNumber, amount: formatMoney(r.refund.amount, r.refund.currency, locale) }) : t("refunded", { number: r.creditNumber });
  }

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});
    const input = buildInput(new FormData(e.currentTarget));
    if (!input) return;
    startTransition(async () => {
      const res = await call(() => resolveReturnRequestAction(input));
      if (!res) return;
      if (!res.ok) {
        setError(message(res));
        setFieldErrors(res.fieldErrors ?? {});
        if (res.error === "stale") router.refresh();
        return;
      }
      key.current = newIdempotencyKey();
      onSaved(noticeFor(res.data));
      router.refresh();
    });
  }

  const received = detail.items
    .map((i) => ({ ...i, back: formatUnits(parseUnits(i.receivedGoodQty) + parseUnits(i.receivedDamagedQty)) }))
    .filter((i) => isPositive(i.back));

  return (
    <form onSubmit={submit} noValidate aria-label={t("title")} className="space-y-3 rounded-md border p-3">
      <h3 className="text-sm font-medium">{t("title")}</h3>
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <div role="group" aria-label={t("how")} className="flex flex-wrap gap-2">
          {choices.map((c) => (
            <Button key={c} type="button" variant="outline" aria-pressed={kind === c} className={cn("min-h-11 cursor-pointer", kind === c && "border-foreground bg-accent")} onClick={() => switchTo(c)}>
              {tReturns(`resolution.${c}`)}
            </Button>
          ))}
        </div>
        {error ? <Alert variant="destructive">{error}</Alert> : null}

        {kind === "refund" ? (
          refundBlocked ? <Alert>{t("noInvoice")}</Alert> : quote ? (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">{t("refundHint")}</p>
              {creditNoteId === "" ? (
                <dl className="space-y-1 text-sm tabular-nums">
                  <div className="flex justify-between gap-3"><dt>{t("credit")}</dt><dd>{formatMoney(quote.creditAmount, quote.currency, locale)}</dd></div>
                  <div className="flex justify-between gap-3 font-medium"><dt>{t("due")}</dt><dd>{formatMoney(quote.refundDue, quote.currency, locale)}</dd></div>
                </dl>
              ) : null}
              {options.creditNotes.length > 0 ? (
                <div className="space-y-1.5">
                  <Label htmlFor="resolve-credit-note">{t("useCreditNote")}</Label>
                  <NativeSelect id="resolve-credit-note" className="min-h-11 tabular-nums" value={creditNoteId} onChange={(e) => setCreditNoteId(e.target.value)}>
                    <option value="">{t("newCreditNote")}</option>
                    {options.creditNotes.map((n) => <option key={n.id} value={n.id}>{n.creditNumber}</option>)}
                  </NativeSelect>
                </div>
              ) : null}
              {showPayment ? <RefundFields id="resolve-refund" draft={refund} onChange={setRefund} currency={quote.currency} registers={options.registers} errors={fieldErrors} /> : <Alert>{t("nothingDue")}</Alert>}
            </div>
          ) : <Alert>{t("marketplacePays")}</Alert>
        ) : null}

        {kind === "exchange" ? (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">{t("exchangeHint")}</p>
            <div role="group" aria-label={tReturns("resolution.exchange")} className="flex flex-wrap gap-2">
              {[false, true].map((v) => (
                <Button key={String(v)} type="button" variant="outline" aria-pressed={other === v} className={cn("min-h-11 cursor-pointer", other === v && "border-foreground bg-accent")} onClick={() => setOther(v)}>
                  {t(v ? "different" : "same")}
                </Button>
              ))}
            </div>
            {other ? (
              <div className="space-y-2">
                <p className="text-xs tabular-nums text-muted-foreground">{t("unitsLimit", { quantity: formatNumber(detail.unitsReceived, locale) })}</p>
                <SkuCombobox label={t("addProduct")} warehouseId={warehouseId} excludeProductIds={lines.map((l) => l.productId)} onPick={(hit) => setLines((prev) => [...prev, { productId: hit.id, sku: hit.sku, name: hit.name, quantity: "1" }])} />
                {lines.length > 0 ? (
                  <ul className="divide-y rounded-md border text-sm">
                    {lines.map((l) => (
                      <li key={l.productId} className="grid grid-cols-[minmax(0,1fr)_5.5rem_2.75rem] items-center gap-2 px-3 py-2">
                        <span className="min-w-0"><span className="break-all font-mono tabular-nums">{l.sku}</span> <span className="text-xs text-muted-foreground">{l.name}</span></span>
                        <Input aria-label={t("quantity", { sku: l.sku })} inputMode="decimal" className="min-h-11 text-right tabular-nums" value={l.quantity} onChange={(e) => setLines((prev) => prev.map((x) => (x.productId === l.productId ? { ...x, quantity: e.target.value } : x)))} />
                        <Button type="button" variant="ghost" size="icon" className="size-11 cursor-pointer" aria-label={t("removeProduct", { sku: l.sku })} onClick={() => setLines((prev) => prev.filter((x) => x.productId !== l.productId))}>
                          <X className="size-4" aria-hidden="true" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <FieldError id="resolve-lines-error" messages={fieldMessages(fieldErrors.lines)} />
              </div>
            ) : (
              <ul className="divide-y rounded-md border text-sm">
                {received.map((i) => (
                  <li key={i.id} className="flex justify-between gap-3 px-3 py-2">
                    <span className="min-w-0"><span className="break-all font-mono tabular-nums">{i.sku ?? "—"}</span> · {i.name}</span>
                    <span className="tabular-nums">{formatNumber(i.back, locale)}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="resolve-warehouse">{t("shipFrom")}</Label>
              <NativeSelect id="resolve-warehouse" className="min-h-11" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                {options.warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
              </NativeSelect>
            </div>
          </div>
        ) : null}

        {kind === "marketplace_claim" ? (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">{t("claimHint")}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="resolve-claimed">{t("claimedAmount", { currency })}</Label>
                <Input id="resolve-claimed" name="claimedAmount" inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" aria-invalid={Boolean(fieldErrors.claimedAmount)} aria-describedby="resolve-claimed-error" />
                <FieldError id="resolve-claimed-error" messages={fieldErrors.claimedAmount?.includes("invalid") ? [tReturns("claimRange")] : moneyMessages(fieldErrors.claimedAmount)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="resolve-claim-ref">{t("claimReference")}</Label>
                <Input id="resolve-claim-ref" name="claimReference" autoComplete="off" maxLength={80} className="min-h-11 font-mono tabular-nums" aria-invalid={Boolean(fieldErrors.claimReference)} aria-describedby="resolve-claim-ref-hint resolve-claim-ref-error" />
                <p id="resolve-claim-ref-hint" className="text-xs text-muted-foreground">{t("claimReferenceHint")}</p>
                <FieldError id="resolve-claim-ref-error" messages={fieldMessages(fieldErrors.claimReference)} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="resolve-evidence">{t("evidence")}</Label>
              <Textarea id="resolve-evidence" name="evidenceNotes" aria-invalid={Boolean(fieldErrors.evidenceNotes)} aria-describedby="resolve-evidence-error" rows={3} maxLength={2000} />
              <FieldError id="resolve-evidence-error" messages={fieldMessages(fieldErrors.evidenceNotes)} />
            </div>
          </div>
        ) : null}

        <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={kind === "refund" && refundBlocked}>
          {pending ? tCommon("saving") : t(kind === "refund" ? "submitRefund" : kind === "exchange" ? "submitExchange" : "submitClaim")}
        </Button>
      </fieldset>
    </form>
  );
}
