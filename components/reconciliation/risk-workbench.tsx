"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { runRiskScanAction, saveRiskSettingsAction } from "@/app/(dashboard)/reconciliation/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useActionErrorToast } from "@/components/ui/toaster";
import { formatDateTime } from "@/lib/format";
import type { RiskSettings } from "@/lib/reconciliation/dto";
export function RiskWorkbench({ settings, canManage }: { settings: RiskSettings; canManage: boolean }) {
  const t = useTranslations("reconciliation");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [scanSummary, setScanSummary] = useState<string | null>(null);

  function onSave(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canManage) return;
    const fd = new FormData(event.currentTarget);
    setError(null);
    startTransition(async () => {
      const result = await saveRiskSettingsAction({
        enabled: fd.get("enabled") === "on",
        deadStockDays: Number(fd.get("deadStockDays")),
        overdueGraceDays: Number(fd.get("overdueGraceDays")),
        weightVariancePct: Number(fd.get("weightVariancePct")),
        weightMinShipments: Number(fd.get("weightMinShipments")),
        syncFailureThreshold: Number(fd.get("syncFailureThreshold")),
      });
      if (!result.ok) {
        setError(message(result));
        reportError(result);
      } else router.refresh();
    });
  }

  function onScan() {
    if (!canManage) return;
    setError(null);
    startTransition(async () => {
      const result = await runRiskScanAction();
      if (!result.ok) {
        setError(message(result));
        reportError(result);
        return;
      }
      setScanSummary(
        t("scanResult", {
          raised: result.data.raised,
          dead: result.data.deadStockSkus,
          suppliers: result.data.singleSupplierSkus,
          overdue: result.data.overdueAccounts,
        })
      );
      router.refresh();
    });
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{t("riskTitle")}</h1>
        <p className="text-sm text-muted-foreground">{t("riskSubtitle")}</p>
        {settings.lastScanAt ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("lastScan")}: {formatDateTime(settings.lastScanAt, locale)}
          </p>
        ) : null}
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {scanSummary ? <Alert>{scanSummary}</Alert> : null}
      <form className="space-y-4 rounded-lg border p-4" onSubmit={onSave}>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="enabled" defaultChecked={settings.enabled} disabled={!canManage} className="size-4" />
          {t("riskEnabled")}
        </label>
        <Field label={t("deadStockDays")} name="deadStockDays" defaultValue={settings.deadStockDays} disabled={!canManage} />
        <Field label={t("overdueGraceDays")} name="overdueGraceDays" defaultValue={settings.overdueGraceDays} disabled={!canManage} />
        <Field label={t("weightVariancePct")} name="weightVariancePct" defaultValue={settings.weightVariancePct} disabled={!canManage} />
        <Field label={t("weightMinShipments")} name="weightMinShipments" defaultValue={settings.weightMinShipments} disabled={!canManage} />
        <Field label={t("syncFailureThreshold")} name="syncFailureThreshold" defaultValue={settings.syncFailureThreshold} disabled={!canManage} />
        {canManage ? (
          <Button type="submit" className="min-h-11 w-full" disabled={pending}>
            {pending ? tCommon("saving") : tCommon("save")}
          </Button>
        ) : null}
      </form>
      {canManage ? (
        <Button type="button" variant="outline" className="min-h-11 w-full" disabled={pending} onClick={onScan}>
          {t("runScan")}
        </Button>
      ) : null}
    </div>
  );
}

function Field({ label, name, defaultValue, disabled }: { label: string; name: string; defaultValue: number; disabled?: boolean }) {
  return (
    <div className="space-y-1">
      <Label htmlFor={name}>{label}</Label>
      <Input id={name} name={name} type="number" min={0} className="min-h-11 tabular-nums" defaultValue={defaultValue} disabled={disabled} />
    </div>
  );
}