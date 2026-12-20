"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { createShipmentAction, shopRatesAction } from "@/app/(dashboard)/logistics/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { ShippingModeBadge } from "@/components/logistics/logistics-badges";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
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
  const message = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rates, setRates] = useState<RateShopResult | null>(null);
  const [selected, setSelected] = useState<RateOptionDto | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [boxes, setBoxes] = useState<BoxDraft[]>([{ weight: "1", length: "20", width: "15", height: "10" }]);
  const idem = useRef(newIdempotencyKey());
  const sheetKey = order?.id ?? "closed";

  const mode = queueHints?.shippingMode ?? orderShippingMode({ source: order.source, channel: order.channel, shippingMode: null });
  const marketplaceManaged = mode === "marketplace_managed";

  function shop() {
    setError(null);
    setRates(null);
    setSelected(null);
    startTransition(async () => {
      const res = await shopRatesAction({
        orderId: order.id,
        boxes: boxes.map((b) => ({ ...b, contents: [] })),
        weightUnit,
        dimensionUnit,
      });
      if (!res.ok) {
        setError(message(res));
        return;
      }
      setRates(res.data);
      const rec = res.data.options.find((o) => o.recommended) ?? res.data.options[0] ?? null;
      setSelected(rec);
    });
  }

  function book() {
    if (!canDispatch) return;
    setError(null);
    setNotice(null);
    startTransition(async () => {
      const fd = document.getElementById("dispatch-extra") as HTMLFormElement | null;
      const extra = fd ? new FormData(fd) : new FormData();
      const ewayRaw = String(extra.get("ewayBillValidUntil") ?? "");
      let ewayBillValidUntil: string | null = null;
      if (ewayRaw) {
        const parsed = new Date(ewayRaw);
        if (Number.isNaN(parsed.getTime())) {
          setError(t("ewayValidUntil"));
          return;
        }
        ewayBillValidUntil = parsed.toISOString();
      }
      const res = await createShipmentAction({
        orderId: order.id,
        boxes: boxes.map((b) => ({ ...b, contents: [] })),
        weightUnit,
        dimensionUnit,
        labelFormat: (String(extra.get("labelFormat") ?? "thermal_4x6")) as "thermal_4x6" | "a4",
        courierConnectionId: manualMode ? null : (selected?.connectionId ?? null),
        serviceCode: manualMode ? null : (selected?.serviceCode ?? null),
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
      });
      if (!res.ok) {
        setError(message(res));
        return;
      }
      idem.current = newIdempotencyKey();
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
          {order.stockShort ? <Alert variant="destructive" className="py-1 text-xs">{t("colStatus")}: stock short</Alert> : null}
        </div>
        {marketplaceManaged ? (
          <Alert className="mt-3">{t("routeMarketplace")}</Alert>
        ) : null}
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        {notice ? <Alert variant="success" className="mt-3">{notice}</Alert> : null}

        {!marketplaceManaged ? (
          <>
            <section className="mt-4 space-y-2">
              <h3 className="text-sm font-medium">{t("multiBox")}</h3>
              {boxes.map((box, i) => (
                <BoxRow
                  key={i}
                  box={box}
                  onChange={(next: BoxDraft) => setBoxes((prev) => prev.map((b, j) => (j === i ? next : b)))}
                  onRemove={boxes.length > 1 ? () => setBoxes((prev) => prev.filter((_, j) => j !== i)) : undefined}
                  weightUnit={weightUnit}
                  dimensionUnit={dimensionUnit}
                />
              ))}
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setBoxes((b) => [...b, { weight: "1", length: "20", width: "15", height: "10" }])}>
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

            <form id="dispatch-extra" className="mt-4 space-y-3">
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
                      <Input id="tr-name" name="transporterName" className="min-h-11" required />
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor="tr-veh">{t("vehicleNumber")}</Label>
                        <Input id="tr-veh" name="vehicleNumber" className="min-h-11 uppercase" />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="tr-lr">{t("lrNumber")}</Label>
                        <Input id="tr-lr" name="lrNumber" className="min-h-11 font-mono tabular-nums" />
                      </div>
                    </div>
                    {canViewCost ? (
                      <div className="space-y-1.5">
                        <Label htmlFor="tr-fr">{t("manualFreight")}</Label>
                        <Input id="tr-fr" name="manualFreight" className="min-h-11 tabular-nums" />
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <Button
                  type="button"
                  className="min-h-11 w-full"
                  disabled={pending || (!manualMode && !selected)}
                  onClick={book}
                >
                  {pending ? tCommon("saving") : t("bookShipment")}
                </Button>
              </fieldset>
            </form>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function BoxRow({
  box,
  onChange,
  onRemove,
  weightUnit,
  dimensionUnit,
}: {
  box: BoxDraft;
  onChange: (b: BoxDraft) => void;
  onRemove?: () => void;
  weightUnit: string;
  dimensionUnit: string;
}) {
  const t = useTranslations("logistics");
  return (
    <div className="grid gap-2 rounded-md border p-2 sm:grid-cols-4">
      <Input className="min-h-11 tabular-nums" placeholder={`${t("boxWeight")} (${weightUnit})`} value={box.weight} onChange={(e) => onChange({ ...box, weight: e.target.value })} />
      <Input className="min-h-11 tabular-nums" placeholder={`L (${dimensionUnit})`} value={box.length} onChange={(e) => onChange({ ...box, length: e.target.value })} />
      <Input className="min-h-11 tabular-nums" placeholder={`W (${dimensionUnit})`} value={box.width} onChange={(e) => onChange({ ...box, width: e.target.value })} />
      <div className="flex gap-1">
        <Input className="min-h-11 tabular-nums" placeholder={`H (${dimensionUnit})`} value={box.height} onChange={(e) => onChange({ ...box, height: e.target.value })} />
        {onRemove ? (
          <Button type="button" variant="ghost" className="min-h-11" onClick={onRemove}>
            ×
          </Button>
        ) : null}
      </div>
    </div>
  );
}