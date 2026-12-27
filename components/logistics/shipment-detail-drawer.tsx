"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { ErrorForm, useFormErrors } from "@/components/forms/use-form-errors";
import {
  cancelShipmentAction,
  recordShipmentEventAction,
  revokeTrackingLinkAction,
  runSandboxCourierAction,
  syncShipmentAction,
} from "@/app/(dashboard)/logistics/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { LabelDownloadButton } from "@/components/logistics/label-download-button";
import { RouteBadge, ShipmentStatusBadge } from "@/components/logistics/logistics-badges";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { formatDateTime, formatMoney } from "@/lib/format";
import type { ShipmentDetail } from "@/lib/logistics/dto";
import { MANAGER_ONLY_STATUSES, shipmentCancelSchema, shipmentEventSchema, SIMULATOR_STATUSES } from "@/lib/logistics/schemas";

export function ShipmentDetailDrawer({
  shipment,
  canCancel,
  canDispatch,
  canViewCost,
  sandboxEnabled,
  publicTrackBase,
  timeZone,
  historySlot,
  onClose,
}: {
  shipment: ShipmentDetail;
  canCancel: boolean;
  canDispatch: boolean;
  canViewCost: boolean;
  sandboxEnabled: boolean;
  publicTrackBase: string;
  timeZone: string;
  historySlot: React.ReactNode;
  onClose: () => void;
}) {
  const t = useTranslations("logistics");
  const message = useActionMessage();
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const eventFields = useFormErrors({ groupKey: "shipment-event" });
  const cancelFields = useFormErrors({ groupKey: "shipment-cancel" });
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelStep, setCancelStep] = useState(false);
  const [revokeStep, setRevokeStep] = useState(false);
  const [labelNotice, setLabelNotice] = useState(false);
  // Separate keys per operation, each replaced after it succeeds: a later retry must queue new work.
  const eventKey = useRef(newIdempotencyKey());
  const cancelKey = useRef(newIdempotencyKey());

  // The server always supplies a full origin (configured URL, else this request's host).
  const trackUrl = shipment.trackingPath && publicTrackBase ? `${publicTrackBase}${shipment.trackingPath}` : null;

  function copyTrack() {
    if (!trackUrl) return;
    void navigator.clipboard.writeText(trackUrl).then(() => setNotice(t("trackLinkCopied")));
  }

  function revokeTrack() {
    if (!revokeStep) {
      setRevokeStep(true);
      return;
    }
    setError(null);
    startTransition(async () => {
      const res = await revokeTrackingLinkAction({ shipmentId: shipment.id });
      setRevokeStep(false);
      if (!res.ok) setError(message(res));
      else router.refresh();
    });
  }

  return (
    <Sheet open onOpenChange={(v) => { if (!v) onClose(); }}>
      <SheetContent key={shipment.id} className="w-full overflow-y-auto sm:max-w-xl">
        <SheetHeader className="pr-14">
          <SheetTitle className="font-mono tabular-nums">{shipment.awb ?? shipment.id.slice(0, 8)}</SheetTitle>
          <SheetDescription className="tabular-nums">{shipment.orderNumber ?? t("shipmentDrawer")}</SheetDescription>
        </SheetHeader>
        <div className="mt-2 flex flex-wrap gap-2">
          <ShipmentStatusBadge status={shipment.status} />
          <RouteBadge route={shipment.route} />
          {shipment.sandbox ? <Alert className="py-0 text-xs">{t("modeSandbox")}</Alert> : null}
        </div>
        {error ? <Alert variant="destructive" className="mt-3">{error}</Alert> : null}
        {notice ? <Alert variant="success" className="mt-3">{notice}</Alert> : null}
        {labelNotice ? <Alert className="mt-3">{t("labelPending")}</Alert> : null}

        <section className="mt-4 space-y-1 text-sm tabular-nums">
          {shipment.billableWeightKg ? <p>{t("colWeight")}: {shipment.billableWeightKg} kg</p> : null}
          {shipment.estimatedDeliveryAt ? (
            <p>{t("colEdd")}: {formatDateTime(shipment.estimatedDeliveryAt, locale, timeZone)}</p>
          ) : null}
          {canViewCost && shipment.freight?.quoted ? (
            <p>
              {t("freightQuoted")}: {formatMoney(shipment.freight.quoted, shipment.freight.currency ?? shipment.currency ?? "INR", locale)}
            </p>
          ) : null}
        </section>

        <div className="mt-4 flex flex-wrap gap-2">
          <LabelDownloadButton
            shipmentId={shipment.id}
            hasLabel={shipment.hasLabel}
            onPendingMessage={() => setLabelNotice(true)}
            variant="outline"
          />
          <Button variant="outline" className="min-h-11" asChild>
            <a href={`/logistics/shipments/${shipment.id}/packing-slip`} target="_blank" rel="noopener">
              {t("packingSlip")}
            </a>
          </Button>
          {trackUrl ? (
            <Button type="button" variant="outline" className="min-h-11" onClick={copyTrack}>
              {t("copyTrackLink")}
            </Button>
          ) : null}
          {shipment.trackingPath && canCancel ? (
            <Button type="button" variant={revokeStep ? "destructive" : "outline"} className="min-h-11" disabled={pending} onClick={revokeTrack}>
              {revokeStep ? t("confirmRevokeTrackLink") : t("revokeTrackLink")}
            </Button>
          ) : null}
          {revokeStep ? (
            <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={() => setRevokeStep(false)}>
              {t("keepTrackLink")}
            </Button>
          ) : null}
        </div>
        {revokeStep ? <p className="mt-2 text-sm text-destructive" role="status">{t("revokeTrackLinkWarning")}</p> : null}
        {shipment.trackingRevoked ? <p className="mt-2 text-sm text-muted-foreground">{t("trackLinkRevoked")}</p> : null}

        {canDispatch ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={pending}
              onClick={() => {
                startTransition(async () => {
                  const res = await syncShipmentAction({
                    shipmentId: shipment.id,
                    kind: "tracking",
                    idempotencyKey: newIdempotencyKey(),
                  });
                  if (!res.ok) setError(message(res));
                  else {
                    setNotice(t("syncTracking"));
                    router.refresh();
                  }
                });
              }}
            >
              {t("syncTracking")}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={pending}
              onClick={() => {
                startTransition(async () => {
                  const res = await syncShipmentAction({
                    shipmentId: shipment.id,
                    kind: "label",
                    idempotencyKey: newIdempotencyKey(),
                  });
                  if (!res.ok) setError(message(res));
                  else {
                    setNotice(t("syncLabel"));
                    router.refresh();
                  }
                });
              }}
            >
              {t("syncLabel")}
            </Button>
            {sandboxEnabled ? (
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={pending}
                onClick={() => {
                  startTransition(async () => {
                    const res = await runSandboxCourierAction();
                    if (!res.ok) setError(message(res));
                    else router.refresh();
                  });
                }}
              >
                {t("runSandbox")}
              </Button>
            ) : null}
          </div>
        ) : null}

        <section className="mt-4">
          <h3 className="text-sm font-medium">{t("trackingTimeline")}</h3>
          <ol className="mt-2 space-y-2 text-sm">
            {shipment.events.map((e) => (
              <li key={e.id} className="flex justify-between gap-2 border-b pb-2">
                <span>{e.description ?? e.code}</span>
                <time className="shrink-0 tabular-nums text-muted-foreground" dateTime={e.at}>
                  {formatDateTime(e.at, locale, timeZone)}
                </time>
              </li>
            ))}
          </ol>
        </section>

        {shipment.boxes.length > 0 ? (
          <section className="mt-4">
            <h3 className="text-sm font-medium">{t("multiBox")}</h3>
            <ul className="mt-2 divide-y rounded-md border text-sm tabular-nums">
              {shipment.boxes.map((b) => (
                <li key={b.number} className="flex justify-between px-3 py-2">
                  <span>#{b.number} · {b.weightKg} kg</span>
                  {b.childAwb ? <span className="text-muted-foreground">{t("childAwb")} {b.childAwb}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {canDispatch && (shipment.sandbox || shipment.route === "manual") ? (
          <ErrorForm form={eventFields}
            className="mt-4 space-y-2 rounded-md border p-3"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const status = String(fd.get("simStatus") ?? "");
              if (!SIMULATOR_STATUSES.includes(status as (typeof SIMULATOR_STATUSES)[number])) return;
              setError(null);
              const input = {
                shipmentId: shipment.id,
                status: status as (typeof SIMULATOR_STATUSES)[number],
                location: String(fd.get("location") ?? "") || null,
                reasonCode: String(fd.get("reasonCode") ?? "") || null,
                idempotencyKey: eventKey.current,
              };
              if (!eventFields.validate(shipmentEventSchema, input)) return;
              startTransition(async () => {
                const res = await recordShipmentEventAction(input);
                if (!res.ok) setError(eventFields.report(res));
                else {
                  eventKey.current = newIdempotencyKey();
                  eventFields.saved();
                  router.refresh();
                }
              });
            }}
          >
            <p className="text-sm font-medium">{shipment.sandbox ? t("sandboxSimulator") : t("updateStatus")}</p>
            <fieldset disabled={pending} className="space-y-2">
              <NativeSelect aria-label={t("filterStatus")} name="simStatus" data-field="status" className="min-h-11" defaultValue="picked_up">
                {SIMULATOR_STATUSES.filter((s) => canCancel || !MANAGER_ONLY_STATUSES.has(s)).map((s) => (
                  <option key={s} value={s}>{t(`status.${s}`)}</option>
                ))}
              </NativeSelect>
              <Input name="location" className="min-h-11" aria-label={t("eventLocation")} placeholder={t("eventLocation")} />
              <Button type="submit" className="min-h-11 w-full" variant="outline">
                {t("updateStatus")}
              </Button>
            </fieldset>
          </ErrorForm>
        ) : null}

        {canCancel && !shipment.cancelPending && ["pending", "created", "pickup_scheduled"].includes(shipment.status) ? (
          <ErrorForm form={cancelFields}
            className="mt-4 space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              setError(null);
              const input = {
                shipmentId: shipment.id,
                expectedUpdatedAt: shipment.updatedAt,
                reason: String(fd.get("reason") ?? ""),
                idempotencyKey: cancelKey.current,
              };
              if (!cancelFields.validate(shipmentCancelSchema, input)) return;
              if (!cancelStep) {
                setCancelStep(true);
                return;
              }
              startTransition(async () => {
                const res = await cancelShipmentAction(input);
                if (!res.ok) setError(cancelFields.report(res));
                else {
                  cancelKey.current = newIdempotencyKey();
                  cancelFields.saved();
                  setCancelStep(false);
                  router.refresh();
                }
              });
            }}
          >
            <fieldset disabled={pending} className="space-y-2">
              <Label htmlFor="cancel-reason">{t("cancelReason")}</Label>
              <Textarea id="cancel-reason" name="reason" className="min-h-11" required />
              {cancelStep ? <p className="text-sm text-destructive">{t("cancelConfirm")}</p> : null}
              <Button type="submit" variant="destructive" className="min-h-11 w-full">
                {cancelStep ? t("confirmCancel") : t("cancelShipment")}
              </Button>
            </fieldset>
          </ErrorForm>
        ) : null}

        <div className="mt-6">{historySlot}</div>
      </SheetContent>
    </Sheet>
  );
}