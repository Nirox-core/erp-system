"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { setOrderTransportAction } from "@/app/(dashboard)/orders/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { KEEP_TAX, LineTax, NO_TAX_CHOICE, taxChoicePayload } from "@/components/commerce/line-tax";
import { newTransport, NoTransportItem, TransportFields, type TransportDraft } from "@/components/commerce/transport-charge";
import { useFocusNext } from "@/components/forms/use-focus-next";
import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { formatMoney, formatNumber } from "@/lib/format";
import { formatUnits, isPlainDecimal, lineGross, parseUnits } from "@/lib/money/decimal";
import type { OrderDetail, OrderItemDto } from "@/lib/orders/dto";
import { orderTransportSchema } from "@/lib/orders/schemas";
import type { TaxCodeTable } from "@/lib/tax/rates";
import type { TransportSettingsDTO } from "@/lib/tax/transport-schemas";

/** What is charged for the whole line, the way its price was typed (with or without tax). */
function lineCharge(line: OrderItemDto): string {
  if (line.unitPrice === null || !isPlainDecimal(line.unitPrice) || !isPlainDecimal(line.quantity)) return "";
  return formatUnits(lineGross(parseUnits(line.quantity), parseUnits(line.unitPrice), 4) - parseUnits(line.discount ?? "0"));
}

/** A delivery challan closes an order for changes too, but there is nothing to credit yet. */
export const hasTaxInvoice = (order: OrderDetail) => order.invoices.some((i) => i.source === "erp" && i.invoiceType === "tax_invoice" && i.status !== "void");

type Editing = { lineNo: number | null; draft: TransportDraft };

/** Add, change or remove the transport charge (or another service) of a saved order. Only for roles that may change it. */
export function OrderTransport({
  order,
  settings,
  table,
  canSaveOnItem,
}: {
  order: OrderDetail;
  settings: TransportSettingsDTO | null;
  table: TaxCodeTable | undefined;
  canSaveOnItem: boolean;
}) {
  const t = useTranslations("transport");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "order-transport" });
  const key = useRef(newIdempotencyKey());
  const focusNext = useFocusNext();
  // The order changed under an open editor: its line numbers and amounts may be others now.
  const [seen, setSeen] = useState(order.updatedAt);
  if (seen !== order.updatedAt) {
    setSeen(order.updatedAt);
    setEditing(null);
    setRemoving(null);
  }

  const lines = order.items.filter((line) => line.itemKind === "service");
  const open = order.taxState === "editable";
  const services = settings?.services ?? [];
  // The same service twice on one order is refused: change its amount instead.
  const free = services.filter((s) => !lines.some((line) => line.productId === s.id));
  const hint = order.transportRateHint;
  const locked =
    order.taxState === "invoiced"
      ? t(hasTaxInvoice(order) ? "lockedInvoiced" : "lockedChallan")
      : order.taxState === "shipped"
        ? t("lockedShipped")
        : ["cancelled", "return_rto"].includes(order.status)
          ? t("lockedClosed")
          : t("lockedChannel");

  function start(next: Editing | null) {
    focusNext(next ? "order-transport-amount" : editing && editing.lineNo !== null ? `order-transport-change-${editing.lineNo}` : "order-transport-add");
    setEditing(next);
    setRemoving(null);
    setError(null);
    fields.clear();
  }

  function save(input: Parameters<typeof setOrderTransportAction>[0], done: string) {
    setError(null);
    startTransition(async () => {
      const result = await setOrderTransportAction(input);
      if (!result.ok) {
        setError(fields.report(result));
        return;
      }
      key.current = newIdempotencyKey();
      start(null);
      focusNext("order-transport-title");
      fields.saved(done);
      router.refresh();
    });
  }

  const stamp = () => ({ orderId: order.id, expectedUpdatedAt: order.updatedAt, idempotencyKey: key.current });

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editing || pending) return;
    const { lineNo, draft } = editing;
    if (lineNo === null && !draft.productId) return fields.show({ productId: "required" });
    const { taxReason, ...tax } = taxChoicePayload(draft);
    const input = {
      ...stamp(),
      action: "set" as const,
      lineNo,
      productId: lineNo === null ? draft.productId : null,
      amount: draft.amount.trim() || undefined,
      ...(draft.taxCode === KEEP_TAX ? {} : { ...tax, reason: taxReason }),
    };
    if (!fields.validate(orderTransportSchema, input)) return;
    save(input, t("saved"));
  }

  return (
    <section aria-labelledby="order-transport-title" className="mt-4 space-y-2">
      <h3 id="order-transport-title" tabIndex={-1} className="text-sm font-medium">
        {t("title")}
      </h3>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <ErrorForm form={fields} onSubmit={onSubmit} noValidate className="space-y-2">
        <fieldset disabled={pending} className="min-w-0 space-y-2">
          {lines.map((line) => {
            const name = line.name;
            const editingThis = editing?.lineNo === line.lineNo ? editing : null;
            return (
              <div key={line.id} role="group" aria-label={name} className="space-y-2 rounded-md border p-3 text-sm">
                <div className="flex justify-between gap-3">
                  <span className="min-w-0 break-words">{name}</span>
                  <span className="shrink-0 tabular-nums">{formatMoney(lineCharge(line), order.currency, locale)}</span>
                </div>
                {line.taxRate !== null ? <LineTax code={line.taxCode} rate={line.taxRate} /> : null}
                {hint?.lineNo === line.lineNo ? (
                  <div className="space-y-2 rounded-md border border-amber-600/40 p-3">
                    <p className="text-xs tabular-nums text-amber-800 dark:text-amber-300">
                      {t("rateHint", { gst: String(order.taxRegime === "IN_GST"), goods: formatNumber(hint.goodsRate, locale), saved: formatNumber(hint.savedRate, locale) })}
                    </p>
                    {open ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11"
                        onClick={() => save({ ...stamp(), action: "set", lineNo: line.lineNo, productId: null, amount: lineCharge(line), taxCode: null, reason: null }, t("saved"))}
                      >
                        {t("matchGoods")}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {!open ? null : editingThis ? (
                  <Editor
                    editing={editingThis}
                    pending={pending}
                    onCancel={() => start(null)}
                    fields={
                      <TransportFields
                        id="order-transport"
                        names={{ amount: "amount", tax: "", reason: "reason" }}
                        services={[]}
                        service={line}
                        value={editingThis.draft}
                        onChange={(draft) => setEditing({ ...editingThis, draft })}
                        table={table}
                        keepLabel={t("keepTax", { rate: formatNumber(line.taxRate ?? "0", locale) })}
                        canOverrideTax
                        canSaveOnItem={canSaveOnItem}
                      />
                    }
                  />
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      id={`order-transport-change-${line.lineNo}`}
                      aria-label={t("changeItem", { name })}
                      onClick={() => start({ lineNo: line.lineNo, draft: { productId: line.productId ?? "", amount: lineCharge(line), ...NO_TAX_CHOICE, taxCode: KEEP_TAX } })}
                    >
                      {t("change")}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      aria-label={removing === line.lineNo ? undefined : t("removeItem", { name })}
                      onClick={() => {
                        if (removing !== line.lineNo) {
                          setEditing(null);
                          fields.clear();
                          setRemoving(line.lineNo);
                          return;
                        }
                        save({ ...stamp(), action: "remove", lineNo: line.lineNo }, t("removed"));
                      }}
                    >
                      {removing === line.lineNo ? t("confirmRemove") : tCommon("remove")}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
          {!open ? (
            <>
              <Button type="button" variant="outline" className="min-h-11" disabled aria-describedby="order-transport-locked">
                {t("add")}
              </Button>
              <p id="order-transport-locked" className="text-xs text-muted-foreground">
                {locked}
              </p>
            </>
          ) : services.length === 0 ? (
            <NoTransportItem canSetUp />
          ) : editing && editing.lineNo === null ? (
            <div className="rounded-md border p-3">
              <Editor
                editing={editing}
                pending={pending}
                onCancel={() => start(null)}
                fields={
                  <TransportFields
                    id="order-transport"
                    names={{ productId: "productId", amount: "amount", tax: "", reason: "reason" }}
                    services={free}
                    service={free.find((s) => s.id === editing.draft.productId) ?? null}
                    value={editing.draft}
                    onChange={(draft) => setEditing({ ...editing, draft })}
                    table={table}
                    canOverrideTax
                    canSaveOnItem={canSaveOnItem}
                  />
                }
              />
            </div>
          ) : free.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              id="order-transport-add"
              className="min-h-11"
              onClick={() => {
                const draft = newTransport(settings);
                start({ lineNo: null, draft: free.some((s) => s.id === draft.productId) ? draft : { ...draft, productId: "" } });
              }}
            >
              {t("add")}
            </Button>
          ) : null}
        </fieldset>
      </ErrorForm>
    </section>
  );
}

function Editor({ editing, pending, fields, onCancel }: { editing: Editing; pending: boolean; fields: React.ReactNode; onCancel: () => void }) {
  const t = useTranslations("transport");
  const tCommon = useTranslations("common");
  return (
    <div className="space-y-3">
      {fields}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11">
          {pending ? tCommon("saving") : t(editing.lineNo === null ? "saveNew" : "save")}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" onClick={onCancel}>
          {tCommon("cancel")}
        </Button>
      </div>
    </div>
  );
}
