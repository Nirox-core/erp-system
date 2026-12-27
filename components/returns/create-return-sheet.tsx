"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { ErrorForm, FormFieldError, useFormErrors } from "@/components/forms/use-form-errors";
import { returnCreateSchema } from "@/lib/returns/schemas";
import { createReturnRequestAction } from "@/app/(dashboard)/returns/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useQueryPatch } from "@/components/crm/use-query-patch";
import { useActionCall } from "@/components/settings/use-action-call";
import { orderStatusTone, StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { formatDate, formatNumber } from "@/lib/format";
import { channelKey, orderStatusKey } from "@/lib/i18n-keys";
import type { ReturnableLine } from "@/lib/returns/dto";

import { useReturnsMessage } from "./use-returns-message";

/** An order without any amount: warehouse staff open this form too. */
export type ReturnOrderOption = { id: string; ref: string; channel: string; status: string; customerName: string | null; placedAt: string };
export type CreateReturnData = {
  query: string;
  orders: ReturnOrderOption[];
  order: (ReturnOrderOption & { /** Units come back to where the order shipped from. */ location: string | null; shipped: boolean; lines: ReturnableLine[] }) | null;
};

const lineKey = (l: ReturnableLine) => `${l.orderItemId}:${l.componentProductId ?? ""}`;
const isZero = (v: string) => /^0*(\.0*)?$/.test(v);

export function CreateReturnSheet({ data, timeZone, onClose }: { data: CreateReturnData; timeZone: string; onClose: () => void }) {
  const t = useTranslations("returns.create");
  const { order } = data;
  return (
    <Sheet open onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("hint")}</SheetDescription>
        </SheetHeader>
        {order ? <ReturnForm key={order.id} order={order} /> : <OrderSearch data={data} timeZone={timeZone} />}
      </SheetContent>
    </Sheet>
  );
}

function OrderSearch({ data, timeZone }: { data: CreateReturnData; timeZone: string }) {
  const t = useTranslations("returns.create");
  const tOrders = useTranslations("orders");
  const tChannels = useTranslations("channels");
  const locale = useLocale();
  const patch = useQueryPatch("/returns");
  return (
    <div className="mt-4 space-y-4">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          patch({ orderQ: String(new FormData(e.currentTarget).get("orderQ") ?? "").trim() || undefined });
        }}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="ret-order-q">{t("findOrder")}</Label>
          <Input id="ret-order-q" name="orderQ" key={data.query} defaultValue={data.query} maxLength={200} autoComplete="off" className="min-h-11" placeholder={t("findHint")} />
        </div>
        <Button type="submit" variant="outline" className="min-h-11 cursor-pointer">{t("find")}</Button>
      </form>
      <section className="space-y-2" aria-label={t("results")}>
        <h3 className="text-sm font-medium">{t("results")}</h3>
        {data.orders.length === 0 ? <p className="text-sm text-muted-foreground">{t("noOrders")}</p> : (
          <ul className="divide-y rounded-md border text-sm">
            {data.orders.map((o) => (
              <li key={o.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="min-w-0">
                  <span className="break-all font-mono tabular-nums">{o.ref}</span>
                  <span className="block text-xs text-muted-foreground">
                    {[tChannels(channelKey(o.channel)), o.customerName, formatDate(o.placedAt, locale, timeZone)].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <StatusBadge tone={orderStatusTone(o.status)}>{tOrders(`status.${orderStatusKey(o.status)}`)}</StatusBadge>
                  <Button type="button" variant="outline" className="min-h-11 cursor-pointer" aria-label={`${t("pick")} ${o.ref}`} onClick={() => patch({ orderId: o.id })}>{t("pick")}</Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ReturnForm({ order }: { order: NonNullable<CreateReturnData["order"]> }) {
  const t = useTranslations("returns.create");
  const tReturns = useTranslations("returns");
  const tOrders = useTranslations("orders");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const patch = useQueryPatch("/returns");
  const message = useReturnsMessage();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "return-create", labels: { items: t("items") } });
  const [qty, setQty] = useState<Record<string, string>>({});
  const call = useActionCall(setError);
  const key = useRef(newIdempotencyKey());

  const isSent = (l: ReturnableLine) => !isZero((qty[lineKey(l)] ?? "").trim());
  useClearOnRowChange(fields.clear, "items", order.lines.filter(isSent).map(lineKey).join(" "));

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const items = order.lines
      .filter(isSent)
      .map((l) => ({ orderItemId: l.orderItemId, componentProductId: l.componentProductId, quantity: (qty[lineKey(l)] ?? "").trim() }));
    setError(null);
    if (items.length === 0) return setError(fields.say(t("needQuantity")));
    const input = {
      orderId: order.id, reason: String(fd.get("reason") ?? ""), notes: String(fd.get("notes") ?? "") || null, items, idempotencyKey: key.current,
    };
    if (!fields.validate(returnCreateSchema, input)) return;
    startTransition(async () => {
      const res = await call(() => createReturnRequestAction(input));
      if (!res) return;
      if (!res.ok) {
        setError(fields.report(res, message));
        // Another desk may have taken some of these units: show what is left now.
        if (res.error === "return_exceeds") router.refresh();
        return;
      }
      key.current = newIdempotencyKey();
      fields.saved(t("created", { number: res.data.returnNumber }));
      patch({ new: undefined, orderId: undefined, orderQ: undefined, tab: undefined, returnId: res.data.returnRequestId });
    });
  }

  return (
    <div className="mt-4 space-y-4">
      <div className="space-y-1 rounded-md border p-3 text-sm">
        <p className="flex flex-wrap items-center gap-2">
          <span className="break-all font-mono tabular-nums">{order.ref}</span>
          <StatusBadge tone={orderStatusTone(order.status)}>{tOrders(`status.${orderStatusKey(order.status)}`)}</StatusBadge>
        </p>
        {order.customerName ? <p className="text-muted-foreground">{order.customerName}</p> : null}
        <p><span className="text-muted-foreground">{t("comesTo")}</span> {order.location ?? t("noLocation")}</p>
        <Button type="button" variant="outline" className="min-h-11 cursor-pointer" disabled={pending} onClick={() => patch({ orderId: undefined })}>{t("change")}</Button>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {!order.shipped ? <Alert>{t("notShipped")}</Alert> : order.lines.length === 0 ? <Alert>{t("nothing")}</Alert> : (
        <ErrorForm form={fields} onSubmit={submit} noValidate>
          <fieldset disabled={pending} className="min-w-0 space-y-4">
            <section className="space-y-2">
              <h3 className="text-sm font-medium">{t("items")}</h3>
              <ul className="divide-y rounded-md border text-sm">
                {order.lines.map((l, index) => (
                  <li key={lineKey(l)} className="grid grid-cols-[minmax(0,1fr)_7rem] items-center gap-3 px-3 py-2">
                    <span className="min-w-0">
                      <span className="break-all font-mono tabular-nums">{l.sku ?? "—"}</span> · {l.name}
                      {l.comboName ? <span className="block text-xs text-muted-foreground">{t("partOf", { combo: l.comboName })}</span> : null}
                      <span className="block text-xs tabular-nums text-muted-foreground">{t("returnable", { quantity: formatNumber(l.returnableQty, locale) })}</span>
                    </span>
                    <div className="space-y-1"><Input data-field={isSent(l) ? `items.${order.lines.slice(0, index).filter(isSent).length}.quantity` : undefined} aria-label={t("quantity", { sku: l.sku ?? l.name })} inputMode="decimal" autoComplete="off" placeholder="0" className="min-h-11 text-right tabular-nums" value={qty[lineKey(l)] ?? ""} onChange={(e) => setQty((prev) => ({ ...prev, [lineKey(l)]: e.target.value }))} /></div>
                  </li>
                ))}
              </ul>
              <FormFieldError form={fields} name="items" />
            </section>
            <div className="space-y-1.5">
              <Label htmlFor="ret-reason">{tReturns("reason")}</Label>
              <Input id="ret-reason" name="reason" maxLength={300} autoComplete="off" className="min-h-11" aria-describedby="ret-reason-hint" />
              <p id="ret-reason-hint" className="text-xs text-muted-foreground">{t("reasonHint")}</p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ret-notes">{tReturns("notes")}</Label>
              <Textarea id="ret-notes" name="notes" rows={2} maxLength={1000} />
            </div>
            <Button type="submit" className="min-h-11 w-full cursor-pointer">{pending ? tCommon("saving") : t("submit")}</Button>
          </fieldset>
        </ErrorForm>
      )}
    </div>
  );
}
