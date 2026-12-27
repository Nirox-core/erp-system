"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import { rateShopSchema, shipmentCreateSchema } from "@/lib/logistics/schemas";
import { createShipmentAction, shopRatesAction } from "@/app/(dashboard)/logistics/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { ScanPackLink, solvedByPackScan } from "@/components/logistics/scan-pack-link";
import { ShippingModeBadge } from "@/components/logistics/logistics-badges";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useClearOnRowChange } from "@/components/ui/field-slot";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { formatDateTime, formatMoney } from "@/lib/format";
import type { DispatchQueueItem, RateOptionDto, RateShopResult } from "@/lib/logistics/dto";
import type { OrderDetail } from "@/lib/orders/dto";
import { orderShippingMode } from "@/lib/logistics/routing";

type Unit = "kg" | "lb";
type Dim = "cm" | "in";

type BoxDraft = { weight: string; length: string; width: string; height: string };

export function DispatchDrawer({
  open,
  order,
  queueHints,
  weightUnit,
  dimensionUnit,
  canViewCost,
  canDispatch,
  sandboxWorkspace,
  timeZone,
  onClose,
  onBooked,
}: {
  open: boolean;
  order: OrderDetail;
  queueHints: DispatchQueueItem | null;
  weightUnit: Unit;
  dimensionUnit: Dim;
  canViewCost: boolean;
  canDispatch: boolean;
  sandboxWorkspace: boolean;
  timeZone: string;
  onClose: () => void;
  onBooked: (shipmentId: string) => void;
}) {
  const t = useTranslations("logistics");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const fields = useFormErrors({ groupKey: "dispatch", labels: { boxes: t("multiBox") } });
  const [scanFirst, setScanFirst] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [rates, setRates] = useState<RateShopResult | null>(null);
  const [selected, setSelected] = useState<RateOptionDto | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [boxes, setBoxes] = useState<BoxDraft[]>([{ weight: "1", length: "20", width: "15", height: "10" }]);
  const idem = useRef(newIdempotencyKey());
  const sheetKey = order?.id ?? "closed";

  const mode = queueHints?.shippingMode ?? orderShippingMode(order);
  const marketplaceManaged = mode === "marketplace_managed";

  function shop() {
    setError(null);
    setScanFirst(false);
    setRates(null);
    setSelected(null);
    const input = {
      orderId: order.id,
      boxes: boxes.map((b) => ({ ...b, contents: [] })),
      weightUnit,
      dimensionUnit,
    };
    if (!fields.validate(rateShopSchema, input)) return;
    startTransition(async () => {
      const res = await shopRatesAction(input);
      if (!res.ok) {
        setError(fields.report(res));
        return;
      }
      setRates(res.data);
      const rec = res.data.options.find((o) => o.recommended) ?? res.data.options[0] ?? null;
      setSelected(rec);
    });
  }

  useClearOnRowChange(fields.clear, "boxes", String(boxes.length));

  /** Quotes belong to the cartons they were priced for. */
  function changeBoxes(next: BoxDraft[]) {
    setBoxes(next);
    setRates(null);
    setSelected(null);
  }

  function book() {
    if (!canDispatch) return;
    setError(null);
    setScanFirst(false);
    setNotice(null);
    const fd = document.getElementById("dispatch-extra") as HTMLFormElement | null;
    const extra = fd ? new FormData(fd) : new FormData();
    const ewayRaw = String(extra.get("ewayBillValidUntil") ?? "");
    const ewayDate = new Date(ewayRaw);
    // A date that cannot be read is sent as typed, so the field says so.
    const ewayBillValidUntil = !ewayRaw ? null : Number.isNaN(ewayDate.getTime()) ? ewayRaw : ewayDate.toISOString();
    const input = {
      orderId: order.id,
      boxes: marketplaceManaged ? [] : boxes.map((b) => ({ ...b, contents: [] })),
      weightUnit,
      dimensionUnit,
      labelFormat: (String(extra.get("labelFormat") ?? "thermal_4x6")) as "thermal_4x6" | "a4",
      courierConnectionId: manualMode || marketplaceManaged ? null : (selected?.connectionId ?? null),
      serviceCode: manualMode || marketplaceManaged ? null : (selected?.serviceCode ?? null),
      manual: manualMode
        ? {
            transporterName: String(extra.get("transporterName") ?? ""),
            vehicleNumber: String(extra.get("vehicleNumber") ?? "") || null,
            lrNumber: String(extra.get("lrNumber") ?? "") || null,
            freight: canViewCost && extra.get("manualFreight") ? String(extra.get("manualFreight")) : null,
          }
        : null,
      ewayBillNumber: String(extra.get("ewayBillNumber") ?? "").trim() || null,
      ewayBillValidUntil,
      idempotencyKey: idem.current,
    };
    if (!fields.validate(shipmentCreateSchema, input)) return;
    startTransition(async () => {
      const res = await createShipmentAction(input);
      if (!res.ok) {
        setError(fields.report(res));
        setScanFirst(solvedByPackScan(res));
        return;
      }
      idem.current = newIdempotencyKey();
      fields.saved();
      setNotice(t("shipmentBooked"));
      router.refresh();
      onBooked(res.data.shipmentId);
    });
  }

  return (
    <Sheet open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <SheetContent key={sheetKey} className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle className="font-mono tabular-nums">{order.orderNumber ?? order.externalOrderId}</SheetTitle>
          <SheetDescription>{t("dispatchDrawer")}</SheetDescription>
        </SheetHeader>
        <div className="mt-2 flex flex-wrap gap-2">
          <ShippingModeBadge mode={mode} />
          {order.stockShort ? <Alert variant="destructive" className="py-1 text-xs">{t("stockShort")}</Alert> : null}
        </div>
        {marketplaceManaged ? (
          <Alert className="mt-3">{t("marketplaceHint")}</Alert>
        ) : null}
        {canDispatch && order.status === "confirmed" && !scanFirst ? <ScanPackLink orderId={order.id} className="mt-3" /> : null}
        {error ? (
          <Alert variant="destructive" className="mt-3 space-y-2">
            <p>{error}</p>
            {scanFirst ? <ScanPackLink orderId={order.id} className="w-full text-foreground" /> : null}
          </Alert>
        ) : null}
        {notice ? <Alert variant="success" className="mt-3">{notice}</Alert> : null}

        {marketplaceManaged && canDispatch ? (
          <Button type="button" className="mt-3 min-h-11 w-full" disabled={pending} onClick={book}>
            {pending ? tCommon("saving") : t("fetchMarketplaceLabel")}
          </Button>
        ) : null}

        {!marketplaceManaged ? (
          <ErrorForm form={fields} id="dispatch-extra" onSubmit={(e) => e.preventDefault()}>
            <section className="mt-4 space-y-2">
              <h3 className="text-sm font-medium">{t("multiBox")}</h3>
              {boxes.map((box, i) => (
                <BoxRow
                  key={i}
                  box={box}
                  index={i}
                  onChange={(next: BoxDraft) => changeBoxes(boxes.map((b, j) => (j === i ? next : b)))}
                  onRemove={boxes.length > 1 ? () => changeBoxes(boxes.filter((_, j) => j !== i)) : undefined}
                  weightUnit={weightUnit}
                  dimensionUnit={dimensionUnit}
                />
              ))}
              <Button type="button" variant="outline" className="min-h-11" onClick={() => changeBoxes([...boxes, { weight: "1", length: "20", width: "15", height: "10" }])}>
                {t("addBox")}
              </Button>
            </section>

            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="button" className="min-h-11" variant="outline" disabled={pending} onClick={shop}>
                {t("rateShop")}
              </Button>
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" checked={manualMode} onChange={(e) => setManualMode(e.target.checked)} className="size-4" />
                {t("manualTransport")}
              </label>
            </div>

            {sandboxWorkspace ? <p className="mt-2 text-xs text-muted-foreground">{t("sandboxNote")}</p> : null}

            {rates && !manualMode ? (
              <section className="mt-4 space-y-2">
                {rates.matchedRule ? (
                  <p className="text-xs text-muted-foreground">{t("matchedRule")}: {rates.matchedRule.name}</p>
                ) : null}
                {rates.options.length === 0 ? <p className="text-sm text-muted-foreground">{t("noRates")}</p> : null}
                <ul className="space-y-2">
                  {rates.options.map((opt) => (
                    <li key={`${opt.connectionId}-${opt.serviceCode}`}>
                      <button
                        type="button"
                        className={`w-full rounded-md border p-3 text-left text-sm ${selected?.connectionId === opt.connectionId && selected?.serviceCode === opt.serviceCode ? "border-primary bg-muted" : ""}`}
                        aria-pressed={selected?.connectionId === opt.connectionId && selected?.serviceCode === opt.serviceCode}
                        onClick={() => setSelected(opt)}
                      >
                        <div className="flex justify-between gap-2">
                          <span className="font-medium">{opt.carrier} · {opt.serviceName}</span>
                          <span className="tabular-nums">
                            {canViewCost && opt.amount
                              ? formatMoney(opt.amount, opt.currency, locale)
                              : opt.recommended
                                ? t("recommended")
                                : opt.cheapest
                                  ? t("cheapest")
                                  : "—"}
                          </span>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                          {opt.billableWeightKg} kg · {formatDateTime(opt.estimatedDeliveryAt, locale, timeZone)}
                        </p>
                        <div className="mt-1 flex flex-wrap gap-1">
                          {opt.recommended ? <span className="text-xs">{t("recommended")}</span> : null}
                          {opt.cheapest ? <span className="text-xs">{t("cheapest")}</span> : null}
                          {opt.fastest ? <span className="text-xs">{t("fastest")}</span> : null}
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <div className="mt-4 space-y-3">
              <fieldset disabled={pending || !canDispatch} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="label-format">{t("labelFormat")}</Label>
                  <NativeSelect id="label-format" name="labelFormat" className="min-h-11" defaultValue="thermal_4x6">
                    <option value="thermal_4x6">{t("labelThermal")}</option>
                    <option value="a4">{t("labelA4")}</option>
                  </NativeSelect>
                </div>
                {order.b2bAccountId || queueHints?.isB2b ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="eway">{t("ewayBill")}</Label>
                      <Input id="eway" name="ewayBillNumber" className="min-h-11 font-mono tabular-nums" maxLength={12} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="eway-until">{t("ewayValidUntil")}</Label>
                      <Input id="eway-until" name="ewayBillValidUntil" type="datetime-local" className="min-h-11 tabular-nums" />
                    </div>
                  </div>
                ) : null}
                {manualMode ? (
                  <div className="space-y-2 rounded-md border p-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="tr-name">{t("transporterName")}</Label>
                      <Input id="tr-name" data-field="manual.transporterName" name="transporterName" className="min-h-11" required />
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="tr-veh">{t("vehicleNumber")}</Label>
                        <Input id="tr-veh" data-field="manual.vehicleNumber" name="vehicleNumber" className="min-h-11 uppercase" />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="tr-lr">{t("lrNumber")}</Label>
                        <Input id="tr-lr" data-field="manual.lrNumber" name="lrNumber" className="min-h-11 font-mono tabular-nums" />
                      </div>
                    </div>
                    {canViewCost ? (
                      <div className="space-y-1.5">
                        <Label htmlFor="tr-fr">{t("manualFreight")}</Label>
                        <Input id="tr-fr" data-field="manual.freight" name="manualFreight" className="min-h-11 tabular-nums" />
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <Button
                  type="button"
                  data-form-actions
                  className="min-h-11 w-full"
                  disabled={pending || (!manualMode && !selected)}
                  onClick={book}
                >
                  {pending ? tCommon("saving") : t("bookShipment")}
                </Button>
              </fieldset>
            </div>
          </ErrorForm>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function BoxRow({
  index,
  box,
  onChange,
  onRemove,
  weightUnit,
  dimensionUnit,
}: {
  index: number;
  box: BoxDraft;
  onChange: (b: BoxDraft) => void;
  onRemove?: () => void;
  weightUnit: string;
  dimensionUnit: string;
}) {
  const t = useTranslations("logistics");
  const fields = [
    ["weight", `${t("boxWeight")} (${weightUnit})`],
    ["length", `${t("dim_length")} (${dimensionUnit})`],
    ["width", `${t("dim_width")} (${dimensionUnit})`],
    ["height", `${t("dim_height")} (${dimensionUnit})`],
  ] as const;
  return (
    <div className="flex items-end gap-1 rounded-md border p-2">
      <div className="grid flex-1 grid-cols-2 gap-2 sm:grid-cols-4">
        {fields.map(([field, label]) => (
          <div key={field} className="space-y-1">
            <Label htmlFor={`box-${index}-${field}`} className="text-xs">{label}</Label>
            <Input
              id={`box-${index}-${field}`} data-field={`boxes.${index}.${field}`}
              inputMode="decimal"
              className="min-h-11 tabular-nums"
              value={box[field]}
              onChange={(e) => onChange({ ...box, [field]: e.target.value })}
            />
          </div>
        ))}
      </div>
      {onRemove ? (
        <Button type="button" variant="ghost" className="min-h-11 min-w-11" aria-label={t("removeBox")} onClick={onRemove}>
          ×
        </Button>
      ) : null}
    </div>
  );
}
