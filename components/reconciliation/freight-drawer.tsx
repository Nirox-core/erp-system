"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { reviewFreightAction } from "@/app/(dashboard)/reconciliation/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import { formatMoney } from "@/lib/format";
import type { FreightRow } from "@/lib/reconciliation/dto";
import { FREIGHT_RESOLUTIONS } from "@/lib/reconciliation/schemas";

export function FreightDrawer({ row, canManage, onClose }: { row: FreightRow; canManage: boolean; onClose: () => void }) {
  const t = useTranslations("reconciliation");
  const locale = useLocale();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<"dispute" | "resolve">("dispute");

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function onReview(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const fd = new FormData(event.currentTarget);
    setError(null);
    startTransition(async () => {
      const result = await reviewFreightAction({
        reconciliationId: row.id,
        action,
        resolution: action === "resolve" ? (String(fd.get("resolution")) as (typeof FREIGHT_RESOLUTIONS)[number]) : null,
        creditAmount: String(fd.get("creditAmount") ?? "") || null,
        note: String(fd.get("note") ?? ""),
        expectedUpdatedAt: row.updatedAt,
      });
      if (!result.ok) fail(result);
      else {
        router.refresh();
        onClose();
      }
    });
  }

  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle className="font-mono tabular-nums">{row.awb ?? row.shipmentId.slice(0, 8)}</SheetTitle>
          <SheetDescription>
            {row.carrier ?? "—"} · <StatusBadge tone="info">{t(`freightStatus.${row.status}` as "freightStatus.open")}</StatusBadge>
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-4 p-4 pt-2">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          <dl className="grid grid-cols-2 gap-2 text-sm tabular-nums">
            <div>
              <dt className="text-muted-foreground">{t("expectedAmount")}</dt>
              <dd>{row.expectedAmount && row.currency ? formatMoney(row.expectedAmount, row.currency, locale) : "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("billedAmount")}</dt>
              <dd>{row.billedAmount && row.currency ? formatMoney(row.billedAmount, row.currency, locale) : "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("weightVariance")}</dt>
              <dd>{row.weightVarianceKg ?? "—"} kg</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("codExpected")}</dt>
              <dd>{row.currency ? formatMoney(row.codExpectedAmount, row.currency, locale) : row.codExpectedAmount}</dd>
            </div>
          </dl>
          {canManage && row.status !== "resolved" ? (
            <form className="space-y-3 border-t pt-4" onSubmit={onReview}>
              <NativeSelect aria-label={t("reviewActionLabel")} value={action} onChange={(e) => setAction(e.target.value as "dispute" | "resolve")} className="min-h-11">
                <option value="dispute">{t("disputeBill")}</option>
                <option value="resolve">{t("resolveBill")}</option>
              </NativeSelect>
              {action === "resolve" ? (
                <>
                  <NativeSelect aria-label={t("resolutionLabel")} name="resolution" className="min-h-11" defaultValue="accepted">
                    {FREIGHT_RESOLUTIONS.map((r) => (
                      <option key={r} value={r}>
                        {t(`freightResolution.${r}` as "freightResolution.accepted")}
                      </option>
                    ))}
                  </NativeSelect>
                  <Input aria-label={t("creditAmount")} name="creditAmount" className="min-h-11 tabular-nums" placeholder={t("creditAmount")} />
                </>
              ) : null}
              <div className="space-y-1">
                <Label htmlFor="fr-note">{t("reviewNote")}</Label>
                <Textarea id="fr-note" name="note" rows={3} required={action === "dispute"} />
              </div>
              <Button type="submit" className="min-h-11 w-full" disabled={pending}>
                {t("saveReview")}
              </Button>
            </form>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}