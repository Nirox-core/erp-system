"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import {
  adminChangePlanAction,
  adminSetQuotaOverrideAction,
  adminSetSandboxModeAction,
  adminSuspendTenantAction,
  startImpersonationAction,
} from "@/app/admin/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { announceSupportSessionChange } from "@/components/shell/support-session-sync";
import { StatusBadge } from "@/components/status-badge";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import type { PlanOption, PlatformTenantDetail } from "@/lib/platform/dto";
import { QUOTA_METRICS } from "@/lib/platform/schemas";

import { AiCreditsForm } from "./ai-credits-form";

export function TenantDrawer({
  tenant,
  plans,
  onClose,
}: {
  tenant: PlatformTenantDetail;
  plans: PlanOption[];
  onClose: () => void;
}) {
  const t = useTranslations("admin");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [quotaMode, setQuotaMode] = useState<"set" | "unlimited" | "clear">("set");
  const id = tenant.tenant.tenantId;
  const sandboxConnections = tenant.connections.filter((c) => c.sandbox).length;

  function fail(result: ActionFailure) {
    setError(message(result));
    reportError(result);
  }

  function onPlan(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    setError(null);
    startTransition(async () => {
      const result = await adminChangePlanAction({
        tenantId: id,
        planCode: String(fd.get("planCode") ?? ""),
        allowOverLimit: fd.get("allowOverLimit") === "on",
        reason: String(fd.get("reason") ?? ""),
      });
      if (!result.ok) fail(result);
      else {
        setNotice(t("planChanged"));
        router.refresh();
      }
    });
  }

  function onSuspend(suspend: boolean) {
    const reason = window.prompt(t("reasonRequired"));
    if (!reason) return;
    startTransition(async () => {
      const result = await adminSuspendTenantAction({ tenantId: id, suspend, reason });
      if (!result.ok) fail(result);
      else {
        toastSuccess(t(suspend ? "suspendDone" : "unsuspendDone"));
        router.refresh();
      }
    });
  }

  function onSandboxMode(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const reason = String(new FormData(form).get("reason") ?? "");
    const next = !tenant.tenant.sandboxMode;
    setError(null);
    startTransition(async () => {
      const result = await adminSetSandboxModeAction(id, next, reason);
      if (!result.ok) {
        fail(result);
        // Someone else may have switched it already: show the current mode.
        router.refresh();
      } else {
        form.reset();
        toastSuccess(t(result.data.sandboxMode ? "sandboxDone" : "liveDone"));
        router.refresh();
      }
    });
  }

  function onQuota(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fd = new FormData(event.currentTarget);
    const mode = String(fd.get("mode")) as "set" | "unlimited" | "clear";
    setError(null);
    startTransition(async () => {
      const result = await adminSetQuotaOverrideAction({
        tenantId: id,
        metric: String(fd.get("metric")) as (typeof QUOTA_METRICS)[number],
        mode,
        // A blank field must never become "limit 0": send nothing and let validation refuse it.
        limit: mode === "set" && String(fd.get("limit") ?? "").trim() !== "" ? Number(fd.get("limit")) : null,
        reason: String(fd.get("reason") ?? ""),
      });
      if (!result.ok) fail(result);
      else {
        toastSuccess(t("quotaSaved"));
        router.refresh();
      }
    });
  }

  function onImpersonate() {
    const reason = window.prompt(t("impersonationReason"));
    if (!reason) return;
    startTransition(async () => {
      const result = await startImpersonationAction(id, reason);
      if (!result.ok) fail(result);
      else {
        announceSupportSessionChange();
        router.push("/dashboard");
        router.refresh();
      }
    });
  }

  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto sm:max-w-xl">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle>{tenant.tenant.name}</SheetTitle>
          <SheetDescription>
            {tenant.tenant.slug} · <StatusBadge tone="info">{t(`tenantState.${tenant.tenant.state}` as "tenantState.active")}</StatusBadge>
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-4 p-4 pt-2">
          {error ? <Alert variant="destructive">{error}</Alert> : null}
          {notice ? <Alert>{notice}</Alert> : null}
          <dl className="grid grid-cols-2 gap-2 text-sm">
            <MetaItem label={t("plan")} value={tenant.tenant.planName ?? "—"} />
            <MetaItem label={t("currency")} value={tenant.tenant.currency ?? "—"} />
          </dl>
          {tenant.canImpersonate ? (
            <Button type="button" className="min-h-11 w-full" disabled={pending} onClick={onImpersonate}>
              {t("startImpersonation")}
            </Button>
          ) : (
            <Alert>{t("impersonationBlocked")}</Alert>
          )}
          <form className="space-y-3 border-t pt-4" onSubmit={onPlan}>
            <h3 className="text-sm font-medium">{t("changePlan")}</h3>
            <NativeSelect name="planCode" aria-label={t("plan")} className="min-h-11" defaultValue={tenant.tenant.planCode ?? ""}>
              {plans.map((p) => (
                <option key={p.code} value={p.code}>
                  {p.name}
                </option>
              ))}
            </NativeSelect>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="allowOverLimit" className="size-4" />
              {t("allowOverLimit")}
            </label>
            <Textarea name="reason" rows={2} required aria-label={t("reasonRequired")} placeholder={t("reasonRequired")} minLength={5} />
            <Button type="submit" className="min-h-11 w-full" disabled={pending}>
              {t("changePlan")}
            </Button>
          </form>
          <form className="space-y-3 border-t pt-4" onSubmit={onSandboxMode}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium">{t("workspaceMode")}</h3>
              <StatusBadge tone={tenant.tenant.sandboxMode ? "warning" : "success"}>{t(tenant.tenant.sandboxMode ? "modeSandbox" : "modeLive")}</StatusBadge>
            </div>
            <p className="text-xs text-muted-foreground">{t(tenant.tenant.sandboxMode ? "switchToLiveHint" : "switchToSandboxHint")}</p>
            {sandboxConnections > 0 ? (
              <p className="text-xs tabular-nums text-muted-foreground">{t("sandboxConnections", { count: sandboxConnections })}</p>
            ) : null}
            <Textarea name="reason" rows={2} required minLength={5} maxLength={500} aria-label={t("modeReason")} placeholder={t("reasonRequired")} />
            <Button type="submit" variant="outline" className="min-h-11 w-full" disabled={pending}>
              {t(tenant.tenant.sandboxMode ? "switchToLive" : "switchToSandbox")}
            </Button>
          </form>
          <div className="flex gap-2 border-t pt-4">
            <Button type="button" variant="destructive" className="min-h-11 flex-1" disabled={pending} onClick={() => onSuspend(true)}>
              {t("suspend")}
            </Button>
            <Button type="button" variant="outline" className="min-h-11 flex-1" disabled={pending} onClick={() => onSuspend(false)}>
              {t("unsuspend")}
            </Button>
          </div>
          <form className="space-y-3 border-t pt-4" onSubmit={onQuota}>
            <h3 className="text-sm font-medium">{t("quotaOverride")}</h3>
            <NativeSelect name="metric" aria-label={t("quotaOverride")} className="min-h-11" defaultValue="skus">
              {QUOTA_METRICS.map((m) => (
                <option key={m} value={m}>
                  {t(`quotaMetric.${m}` as "quotaMetric.skus")}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect name="mode" aria-label={t("quotaMode")} className="min-h-11" value={quotaMode} onChange={(e) => setQuotaMode(e.target.value as typeof quotaMode)}>
              <option value="set">{t("quotaSet")}</option>
              <option value="unlimited">{t("quotaUnlimited")}</option>
              <option value="clear">{t("quotaClear")}</option>
            </NativeSelect>
            <Input name="limit" aria-label={t("quotaLimit")} type="number" min={0} required={quotaMode === "set"} disabled={quotaMode !== "set"} className="min-h-11 tabular-nums" placeholder={t("quotaLimit")} />
            <Textarea name="reason" rows={2} required minLength={5} aria-label={t("reasonRequired")} placeholder={t("reasonRequired")} />
            <Button type="submit" className="min-h-11 w-full" disabled={pending}>
              {t("saveQuota")}
            </Button>
          </form>
          <AiCreditsForm tenantId={id} usage={tenant.usage.find((u) => u.metric === "ai_credits")} />
          <ul className="space-y-1 text-sm">
            {tenant.usage.map((u) => (
              <li key={u.metric} className="flex justify-between gap-2 tabular-nums">
                <span>{t(`quotaMetric.${u.metric}` as "quotaMetric.skus")}</span>
                <span>
                  {u.used} / {u.limit ?? "∞"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      </SheetContent>
    </Sheet>
  );
}

function MetaItem({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}