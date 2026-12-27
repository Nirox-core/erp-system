"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { returnReceiveSchema } from "@/lib/returns/schemas";
import { receiveReturnRequestAction } from "@/app/(dashboard)/returns/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { BatchFields } from "@/components/inventory/batch-fields";
import { useActionCall } from "@/components/settings/use-action-call";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatNumber } from "@/lib/format";
import { arrivalPayload, arrivalRows, arrivalRowsSent, plainQuantity, unitsOrNull, type ArrivingUnits, type BatchRow } from "@/lib/inventory/batch-rows";
import { formatUnits } from "@/lib/money/decimal";
import type { ReturnDetail } from "@/lib/returns/dto";

import { useReturnsMessage } from "./use-returns-message";

export type ShippedBatch = { id: string; productId: string; batchNumber: string; expiryDate: string; quantity: string };
type Grade = { good: string; damaged: string };
const ZERO = BigInt(0);
const EMPTY: Grade = { good: "", damaged: "" };
const units = (v: string) => (v.trim() === "" ? ZERO : unitsOrNull(v));

/** Quantities and batches only: warehouse staff use this form, and nothing in it has a price. */
export function ReceiveForm({ detail, batches, today, onSaved }: { detail: ReturnDetail; /** What the order shipped and still has out. */ batches: ShippedBatch[]; today: string; onSaved: (notice: string) => void }) {
  const t = useTranslations("returns.receive");
  const tDetail = useTranslations("returns.detail");
  const tBatches = useTranslations("batches");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const message = useReturnsMessage();
  const [pending, startTransition] = useTransition();
  const [grades, setGrades] = useState<Record<string, Grade>>({});
  const [named, setNamed] = useState<Record<string, BatchRow[]>>({});
  const [complete, setComplete] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({
    groupKey: "return-receive",
    labels: { items: tDetail("items"), batches: tBatches("fieldsTitle") },
    sentence: (field, code) => (field === "reason" && code === "required" ? t("reasonRequired") : null),
  });
  const call = useActionCall(setError);
  const key = useRef(newIdempotencyKey());

  const open = detail.items.filter((i) => (unitsOrNull(i.remainingQty) ?? ZERO) > ZERO);
  const gradeOf = (id: string) => grades[id] ?? EMPTY;
  const isSent = (id: string) => /[1-9]/.test(gradeOf(id).good + gradeOf(id).damaged);
  useClearOnRowChange(fields.clear, "items", open.filter((i) => isSent(i.id)).map((i) => i.id).join(" "));
  const problem = (() => {
    for (const item of open) {
      const good = units(gradeOf(item.id).good);
      const damaged = units(gradeOf(item.id).damaged);
      if (good === null || damaged === null || good < ZERO || damaged < ZERO) return t("invalid");
      if (good + damaged > (unitsOrNull(item.remainingQty) ?? ZERO)) return t("over");
    }
    return null;
  })();

  /** Expiry-tracked products in hand; one product can be on several lines (alone and inside a combo). */
  const tracked = new Map<string, ArrivingUnits & { sku: string }>();
  for (const item of open) {
    if (!item.trackExpiry || !item.productId) continue;
    const sum = tracked.get(item.productId) ?? { sku: item.sku ?? item.name, available: ZERO, damaged: ZERO };
    sum.available += units(gradeOf(item.id).good) ?? ZERO;
    sum.damaged += units(gradeOf(item.id).damaged) ?? ZERO;
    if (sum.available + sum.damaged > ZERO) tracked.set(item.productId, sum);
  }
  const shippedOf = (productId: string) => batches.filter((b) => b.productId === productId);
  const rowsFor = (productId: string, sum: ArrivingUnits) => arrivalRows(productId, named[productId], shippedOf(productId).map((b) => b.id), sum);

  const batchesOf = (productId: string, sum: ArrivingUnits) => arrivalPayload(rowsFor(productId, sum), shippedOf(productId).length > 0).map((b) => ({ ...b, productId }));

  function setGrade(id: string, productId: string | null, patch: Partial<Grade>) {
    setGrades((prev) => ({ ...prev, [id]: { ...(prev[id] ?? EMPTY), ...patch } }));
    // The batch rows follow the counted quantities again.
    if (productId) setNamed((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== productId)));
  }

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    if (problem) return setError(fields.say(problem));
    if (complete && reason.trim().length < 3) return fields.show({ reason: "required" });
    const items = open
      .filter((i) => isSent(i.id))
      .map((i) => ({ itemId: i.id, goodQty: gradeOf(i.id).good.trim() || "0", damagedQty: gradeOf(i.id).damaged.trim() || "0" }));
    const payload = [...tracked].flatMap(([productId, sum]) => batchesOf(productId, sum));
    const input = {
      returnRequestId: detail.id, expectedUpdatedAt: detail.updatedAt, items, batches: payload, complete, reason: complete ? reason : null, idempotencyKey: key.current,
    };
    if (!fields.validate(returnReceiveSchema, input)) return;
    startTransition(async () => {
      const res = await call(() => receiveReturnRequestAction(input));
      if (!res) return;
      if (!res.ok) {
        setError(fields.report(res, message));
        if (res.error === "stale") router.refresh();
        return;
      }
      key.current = newIdempotencyKey();
      fields.saved();
      setGrades({});
      setNamed({});
      setComplete(false);
      setReason("");
      const { good, damaged, remaining, expiredMoved, replayed } = res.data;
      const n = (v: string) => formatNumber(v, locale);
      const zero = (v: string) => !/[1-9]/.test(v);
      onSaved([
        replayed ? t("replayed") : zero(remaining) ? t("saved", { good: n(good), damaged: n(damaged) }) : t(res.data.status === "received" ? "savedMore" : "savedShort", { good: n(good), damaged: n(damaged), remaining: n(remaining) }),
        zero(expiredMoved) ? null : t("expiredMoved", { quantity: n(expiredMoved) }),
      ].filter(Boolean).join(" "));
      router.refresh();
    });
  }

  return (
    <ErrorForm form={fields} onSubmit={submit} noValidate aria-label={t("title")} className="space-y-3 rounded-md border p-3">
      <h3 className="text-sm font-medium">{t("title")}</h3>
      <p className="text-xs text-muted-foreground">{t("hint")}</p>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={pending} className="min-w-0 space-y-3">
        <ul className="divide-y text-sm">
          {open.map((item, index) => {
            const sku = item.sku ?? item.name;
            const grade = gradeOf(item.id);
            return (
              <li key={item.id} className="space-y-2 py-3 first:pt-0">
                <p><span className="break-all font-mono tabular-nums">{sku}</span> · <span className="text-muted-foreground">{item.name}</span></p>
                {item.comboName ? <p className="text-xs text-muted-foreground">{item.comboName}</p> : null}
                <p className="text-xs tabular-nums text-muted-foreground">{tDetail("remaining")}: {formatNumber(item.remainingQty, locale)}</p>
                <div className="grid grid-cols-2 gap-2">
                  {(["good", "damaged"] as const).map((field) => (
                    <div key={field} className="space-y-1.5">
                      <Label htmlFor={`grade-${field}-${item.id}`}>{t(field, { sku })}</Label>
                      <Input id={`grade-${field}-${item.id}`} data-field={isSent(item.id) ? `items.${open.slice(0, index).filter((i) => isSent(i.id)).length}.${field}Qty` : undefined} inputMode="decimal" autoComplete="off" placeholder="0" className="min-h-11 tabular-nums" value={grade[field]} onChange={(e) => setGrade(item.id, item.productId, { [field]: e.target.value })} />
                    </div>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
        <FormFieldError form={fields} name="items" />
        {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
        {open.some((i) => i.trackExpiry) ? <Alert className="border-amber-600/40 text-amber-800 dark:text-amber-300">{t("expiryNotice")}</Alert> : null}
        {[...tracked].map(([productId, sum], index) => {
          const shipped = shippedOf(productId);
          return (
            <div key={productId} className="space-y-2">
              <p className="text-sm">{tBatches.rich("rtoProduct", { sku: sum.sku, code: (chunks) => <span className="font-mono tabular-nums">{chunks}</span> })}</p>
              <BatchFields
                id={`receive-batch-${productId}`}
                offset={[...tracked].slice(0, index).reduce((n, [id, units]) => n + batchesOf(id, units).length, 0)}
                rows={rowsFor(productId, sum)}
                sentRows={arrivalRowsSent(rowsFor(productId, sum), shipped.length > 0)}
                onChange={(rows) => setNamed((prev) => ({ ...prev, [productId]: rows }))}
                // Shipped before the product tracked expiry: the order knows no batch, so it is read off the pack.
                allowNew={shipped.length === 0}
                options={shipped.map((b) => ({ ...b, quantity: plainQuantity(b.quantity) }))}
                today={today}
                buckets
                warnExpired
                target={formatUnits(sum.available + sum.damaged)}
                hint={tBatches(shipped.length === 0 ? "rtoHintUnknown" : "rtoHint")}
              />
            </div>
          );
        })}
        <FormFieldError form={fields} name="batches" />
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <input type="checkbox" className="size-4 shrink-0" checked={complete} onChange={(e) => setComplete(e.target.checked)} />
          {t("complete")}
        </label>
        {complete ? (
          <div className="space-y-1.5">
            <Label htmlFor="receive-reason">{t("completeReason")}</Label>
            <Input id="receive-reason" data-field="reason" maxLength={300} autoComplete="off" className="min-h-11" value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
        ) : null}
        <Button type="submit" className="min-h-11 w-full cursor-pointer" disabled={Boolean(problem)}>{pending ? tCommon("saving") : t("submit")}</Button>
      </fieldset>
    </ErrorForm>
  );
}
