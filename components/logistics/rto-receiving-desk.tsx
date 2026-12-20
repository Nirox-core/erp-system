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
  const message = useActionMessage();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const idem = useRef(newIdempotencyKey());
  const [qty, setQty] = useState<Record<string, { good: string; damaged: string }>>({});

  function ensureQty(itemId: string) {
    return qty[itemId] ?? { good: "0", damaged: "0" };
  }

  function onReceive(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!candidate || !candidate.receivable) return;
    const fd = new FormData(e.currentTarget);
    setError(null);
    setNotice(null);
    const items = candidate.items.map((line) => {
      const q = ensureQty(line.orderItemId);
      return {
        orderItemId: line.orderItemId,
        availableQty: q.good,
        damagedQty: q.damaged,
      };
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
      setNotice(t("rtoReceive"));
      router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-base font-semibold">{t("rtoTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("rtoSubtitle")}</p>
      </div>
      <ScanForm />
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {notice ? <Alert variant="success">{notice}</Alert> : null}
      {scannedAwb && !candidate ? (
        <Alert>{t("rtoScanHint")}</Alert>
      ) : null}
      {candidate ? (
        <div className="space-y-3 rounded-md border p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-lg tabular-nums">{candidate.awb}</span>
            <ShipmentStatusBadge status={candidate.status} />
          </div>
          {!candidate.receivable ? (
            <Alert>{t("rtoScanHint")}</Alert>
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
                      <div className="space-y-1">
                        <Label>{t("rtoGood")}</Label>
                        <Input
                          className="min-h-11 tabular-nums"
                          value={ensureQty(line.orderItemId).good}
                          onChange={(e) =>
                            setQty((prev) => ({ ...prev, [line.orderItemId]: { ...ensureQty(line.orderItemId), good: e.target.value } }))
                          }
                        />
                      </div>
                      <div className="space-y-1">
                        <Label>{t("rtoDamaged")}</Label>
                        <Input
                          className="min-h-11 tabular-nums"
                          value={ensureQty(line.orderItemId).damaged}
                          onChange={(e) =>
                            setQty((prev) => ({ ...prev, [line.orderItemId]: { ...ensureQty(line.orderItemId), damaged: e.target.value } }))
                          }
                        />
                      </div>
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
      ) : null}
    </div>
  );
}

function ScanForm() {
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
        router.push(`/logistics/rto?awb=${encodeURIComponent(awb)}`);
      }}
    >
      <Label htmlFor="rto-awb">{t("rtoScan")}</Label>
      <Input id="rto-awb" name="awb" className="min-h-11 font-mono tabular-nums" autoFocus placeholder={t("rtoScanHint")} />
    </form>
  );
}