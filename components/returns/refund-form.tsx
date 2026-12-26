"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { recordOrderRefundAction } from "@/app/(dashboard)/returns/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionCall } from "@/components/settings/use-action-call";
import { useFieldMessages } from "@/components/settings/use-field-messages";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { toastSuccess } from "@/components/ui/toaster";
import { formatDateTime, formatMoney } from "@/lib/format";
import type { CashRefundRegisterDto } from "@/lib/orders/dto";
import type { RefundDto } from "@/lib/returns/dto";
import { REFUND_METHODS, type OrderRefundInput, type RefundMethod } from "@/lib/returns/schemas";

import { useMoneyFieldMessages, useReturnsMessage } from "./use-returns-message";

export type RefundDraft = { method: RefundMethod | ""; reference: string; amount: string; registerId: string };
export const EMPTY_REFUND: RefundDraft = { method: "", reference: "", amount: "", registerId: "" };
type FieldErrors = Record<string, string[] | undefined>;

/** Only what belongs to the chosen method is sent: cash has no reference, everything else has no register. */
export function refundPayload(d: RefundDraft) {
  const cash = d.method === "cash";
  return {
    method: d.method || null,
    reference: cash ? null : d.reference.trim() || null,
    registerId: (cash && d.registerId) || null,
    amount: d.amount.trim() || null,
  };
}

/** Codes for what is missing; the server checks the same again. */
export function refundGaps(d: RefundDraft): FieldErrors {
  if (!d.method) return { method: ["required"] };
  return d.method !== "cash" && !d.reference.trim() ? { reference: ["required"] } : {};
}

export function RefundFields({
  id,
  draft,
  onChange,
  currency,
  registers,
  errors,
}: {
  id: string;
  draft: RefundDraft;
  onChange: (draft: RefundDraft) => void;
  currency: string;
  /** Open registers; only those counting this currency are offered. */
  registers: CashRefundRegisterDto[];
  errors: FieldErrors;
}) {
  const t = useTranslations("refunds");
  const fieldMessages = useFieldMessages();
  const moneyMessages = useMoneyFieldMessages();
  const set = (patch: Partial<RefundDraft>) => onChange({ ...draft, ...patch });
  const options = registers.filter((r) => r.currency === currency);
  const missing = (field: "method" | "reference") => errors[field]?.includes("required");
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-method`}>{t("method")}</Label>
        <NativeSelect id={`${id}-method`} className="min-h-11" value={draft.method} aria-invalid={Boolean(errors.method)} aria-describedby={`${id}-method-error`} onChange={(e) => set({ method: e.target.value as RefundDraft["method"] })}>
          <option value="">{t("pickMethod")}</option>
          {REFUND_METHODS.map((m) => <option key={m} value={m}>{t(`methods.${m}`)}</option>)}
        </NativeSelect>
        <FieldError id={`${id}-method-error`} messages={missing("method") ? [t("methodRequired")] : fieldMessages(errors.method)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-amount`}>{t("amount", { currency })}</Label>
        <Input id={`${id}-amount`} inputMode="decimal" autoComplete="off" className="min-h-11 tabular-nums" value={draft.amount} aria-invalid={Boolean(errors.amount)} aria-describedby={`${id}-amount-hint ${id}-amount-error`} onChange={(e) => set({ amount: e.target.value })} />
        <p id={`${id}-amount-hint`} className="text-xs text-muted-foreground">{t("amountHint")}</p>
        <FieldError id={`${id}-amount-error`} messages={moneyMessages(errors.amount)} />
      </div>
      {draft.method && draft.method !== "cash" ? (
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor={`${id}-reference`}>{t("reference")}</Label>
          <Input id={`${id}-reference`} autoComplete="off" maxLength={64} className="min-h-11 font-mono tabular-nums" value={draft.reference} aria-invalid={Boolean(errors.reference)} aria-describedby={`${id}-reference-hint ${id}-reference-error`} onChange={(e) => set({ reference: e.target.value })} />
          <p id={`${id}-reference-hint`} className="text-xs text-muted-foreground">{t("referenceHint")}</p>
          <FieldError id={`${id}-reference-error`} messages={missing("reference") ? [t("referenceRequired")] : fieldMessages(errors.reference)} />
        </div>
      ) : null}
      {draft.method === "cash" && options.length > 0 ? (
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor={`${id}-register`}>{t("register")}</Label>
          <NativeSelect id={`${id}-register`} className="min-h-11" value={draft.registerId} aria-describedby={`${id}-register-hint`} onChange={(e) => set({ registerId: e.target.value })}>
            <option value="">{t("noRegister")}</option>
            {options.map((r) => <option key={r.id} value={r.id}>{r.code} · {r.name}</option>)}
          </NativeSelect>
          <p id={`${id}-register-hint`} className="text-xs text-muted-foreground">{t("registerHint")}</p>
        </div>
      ) : null}
    </div>
  );
}

/** Records money that was already paid back on one invoice. Shown to managers while the buyer is owed something. */
export function RecordRefundForm({
  id,
  target,
  owed,
  currency,
  registers,
}: {
  id: string;
  target: Pick<OrderRefundInput, "orderId" | "invoiceId" | "returnRequestId">;
  owed: string;
  currency: string;
  registers: CashRefundRegisterDto[];
}) {
  const t = useTranslations("refunds");
  const locale = useLocale();
  const router = useRouter();
  const message = useReturnsMessage();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState(EMPTY_REFUND);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const call = useActionCall(setError);
  // Kept until a refund is booked, so trying again after a lost reply can't pay twice.
  const key = useRef(newIdempotencyKey());

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const gaps = refundGaps(draft);
    const payload = refundPayload(draft);
    setError(null);
    setFieldErrors(gaps);
    const { method } = payload;
    if (!method || Object.keys(gaps).length > 0) return;
    startTransition(async () => {
      const res = await call(() => recordOrderRefundAction({ ...target, ...payload, method, idempotencyKey: key.current }));
      if (!res) return;
      if (!res.ok) {
        setError(message(res));
        setFieldErrors(res.fieldErrors ?? {});
        return;
      }
      key.current = newIdempotencyKey();
      setDraft(EMPTY_REFUND);
      toastSuccess(res.data.replayed ? t("replayed") : t("recorded", { amount: formatMoney(res.data.amount, res.data.currency, locale), invoice: res.data.invoiceNumber }));
      router.refresh();
    });
  }

  return (
    <form onSubmit={submit} noValidate aria-label={t("formTitle")} className="space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-sm font-medium">{t("formTitle")}</h4>
        <span className="text-sm tabular-nums">{t("owed", { amount: formatMoney(owed, currency, locale) })}</span>
      </div>
      <p className="text-xs text-muted-foreground">{t("formHint")}</p>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <RefundFields id={id} draft={draft} onChange={setDraft} currency={currency} registers={registers} errors={fieldErrors} />
        <Button type="submit" variant="outline" className="min-h-11 w-full cursor-pointer">{t("submit")}</Button>
      </fieldset>
    </form>
  );
}

export function RefundList({ refunds, timeZone }: { refunds: RefundDto[]; timeZone: string }) {
  const t = useTranslations("refunds");
  const locale = useLocale();
  if (refunds.length === 0) return <p className="text-sm text-muted-foreground">{t("empty")}</p>;
  return (
    <ul className="divide-y rounded-md border text-sm">
      {refunds.map((r) => (
        <li key={r.id} className="flex items-start justify-between gap-3 px-3 py-2">
          <span className="min-w-0">
            {t(`methods.${r.method}`)}
            {r.reference ? <span className="break-all font-mono tabular-nums"> · {r.reference}</span> : null}
            <time className="block text-xs tabular-nums text-muted-foreground" dateTime={r.createdAt}>{formatDateTime(r.createdAt, locale, timeZone)}</time>
          </span>
          <span className="shrink-0 tabular-nums">{formatMoney(r.amount, r.currency, locale)}</span>
        </li>
      ))}
    </ul>
  );
}
