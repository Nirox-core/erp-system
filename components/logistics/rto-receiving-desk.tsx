"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";

import { receiveRtoAction } from "@/app/(dashboard)/logistics/actions";
import { newIdempotencyKey } from "@/components/commerce/idempotency";
import { useActionMessage } from "@/components/settings/use-action-message";
import { ShipmentStatusBadge } from "@/components/logistics/logistics-badges";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { RtoCandidateDto } from "@/lib/logistics/dto";

export function RtoReceivingDesk({
  candidate,
  scannedAwb,
}: {
  candidate: RtoCandidateDto | null;
  scannedAwb: string | null;
}) {
  const t = useTranslations("logistics");
  const scanRef = useRef<HTMLInputElement>(null);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-base font-semibold">{t("rtoTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("rtoSubtitle")}</p>
      </div>
      <ScanForm inputRef={scanRef} />
      {scannedAwb && !candidate ? <Alert variant="destructive">{t("rtoNotFound", { awb: scannedAwb })}</Alert> : null}
      {/* Keyed by parcel: quantities, short-close and messages never carry over to the next scan. */}
      {candidate ? <Parcel key={candidate.awb} candidate={candidate} onReceived={() => scanRef.current?.focus()} /> : null}
    </div>
  );
}

function Parcel({ candidate, onReceived }: { candidate: RtoCandidateDto; onReceived: () => void }) {
  const t = useTranslations("logistics");
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const idem = useRef(newIdempotencyKey());
  const [qty, setQty] = useState<Record<string, { good: string; damaged: string }>>({});

  const ensureQty = (itemId: string) => qty[itemId] ?? { good: "0", damaged: "0" };

  function onReceive(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!candidate.receivable) return;
    const form = e.currentTarget;
    const fd = new FormData(form);
    setError(null);
    setNotice(null);
    const items = candidate.items.map((line) => {
      const q = ensureQty(line.orderItemId);
      return { orderItemId: line.orderItemId, availableQty: q.good || "0", damagedQty: q.damaged || "0" };
    });
    startTransition(async () => {
      const res = await receiveRtoAction({
        awb: candidate.awb,
        items,
        closeShort: fd.get("closeShort") === "on",
        reason: String(fd.get("reason") ?? "") || null,
        creditNoteId: null,
        idempotencyKey: idem.current,
      });
      if (!res.ok) {
        setError(message(res));
        return;
      }
      idem.current = newIdempotencyKey();
      setQty({});
      form.reset();
      setNotice(t("rtoReceived"));
      router.refresh();
      onReceived();
    });
  }

  const quantityInput = (itemId: string, sku: string, field: "good" | "damaged") => (
    <div className="space-y-1">
      <Label htmlFor={`rto-${field}-${itemId}`}>{field === "good" ? t("rtoGood") : t("rtoDamaged")}</Label>
      <Input
        id={`rto-${field}-${itemId}`}
        aria-label={`${field === "good" ? t("rtoGood") : t("rtoDamaged")} ${sku}`}
        inputMode="decimal"
        className="min-h-11 tabular-nums"
        value={ensureQty(itemId)[field]}
        onFocus={(e) => e.currentTarget.select()}
        // A scanner types Enter: it must not submit a receipt from a quantity field.
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
        onChange={(e) => setQty((prev) => ({ ...prev, [itemId]: { ...(prev[itemId] ?? { good: "0", damaged: "0" }), [field]: e.target.value } }))}
      />
    </div>
  );

  return (
    <div className="space-y-3 rounded-md border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-lg tabular-nums">{candidate.awb}</span>
        <ShipmentStatusBadge status={candidate.status} />
        <span className="text-sm text-muted-foreground tabular-nums">{[candidate.orderNumber, candidate.carrier].filter(Boolean).join(" · ")}</span>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      {!candidate.receivable ? (
        <Alert>{t("rtoNotReceivable", { status: t(`status.${candidate.status}`) })}</Alert>
      ) : (
        <form onSubmit={onReceive} className="space-y-3">
          <fieldset disabled={pending} className="space-y-3">
            <ul className="divide-y text-sm">
              {candidate.items.map((line) => (
                <li key={line.orderItemId} className="grid gap-2 py-2 sm:grid-cols-5">
                  <span className="sm:col-span-2">
                    <span className="font-mono tabular-nums">{line.sku ?? "—"}</span> · {line.name}
                  </span>
                  <span className="tabular-nums text-muted-foreground">
                    {t("rtoShipped")} {line.shipped} · {t("rtoRemaining")} {line.remaining}
                  </span>
                  {quantityInput(line.orderItemId, line.sku ?? line.name, "good")}
                  {quantityInput(line.orderItemId, line.sku ?? line.name, "damaged")}
                </li>
              ))}
            </ul>
            <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" name="closeShort" className="size-4" />
              {t("rtoCloseShort")}
            </label>
            <div className="space-y-1.5">
              <Label htmlFor="rto-reason">{t("rtoCloseReason")}</Label>
              <Textarea id="rto-reason" name="reason" className="min-h-11" />
            </div>
            <Button type="submit" className="min-h-11 w-full">
              {t("rtoReceive")}
            </Button>
          </fieldset>
        </form>
      )}
    </div>
  );
}

function ScanForm({ inputRef }: { inputRef: React.RefObject<HTMLInputElement | null> }) {
  const t = useTranslations("logistics");
  const router = useRouter();
  return (
    <form
      className="space-y-1.5"
      action="/logistics/rto"
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        const awb = String(fd.get("awb") ?? "").trim();
        if (!awb) return;
        e.currentTarget.reset();
        inputRef.current?.focus();
        router.push(`/logistics/rto?awb=${encodeURIComponent(awb)}`);
      }}
    >
      <Label htmlFor="rto-awb">{t("rtoScan")}</Label>
      <Input ref={inputRef} id="rto-awb" name="awb" className="min-h-11 font-mono tabular-nums" autoFocus placeholder={t("rtoScanHint")} />
    </form>
  );
}
