"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { updateAlertSettingsAction } from "@/app/(dashboard)/settings/notifications/actions";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import type { AlertSettingsDTO } from "@/lib/notifications/queries";

export function AlertSettingsForm({ settings }: { settings: AlertSettingsDTO }) {
  const t = useTranslations("alerts");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [state, setState] = useState(settings);

  function save() {
    startTransition(async () => {
      const result = await updateAlertSettingsAction({
        quietHoursEnabled: state.quietHoursEnabled,
        quietStart: state.quietStart,
        quietEnd: state.quietEnd,
        quietAllowCritical: state.quietAllowCritical,
        surgeEnabled: state.surgeEnabled,
        surgeThreshold: state.surgeThreshold,
        surgeWindowSeconds: state.surgeWindowSeconds,
        // Not from the typed state: the reminder switch saves the same row and moves its stamp.
        expectedUpdatedAt: settings.updatedAt,
      });
      if (result.ok) {
        router.refresh();
        toastSuccess(tCommon("saved"));
      } else {
        if (result.error === "stale") router.refresh();
        reportError(result);
      }
    });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("settingsTitle")}</CardTitle>
        <CardDescription>{t("settingsSubtitle", { timezone: state.timezone })}</CardDescription>
      </CardHeader>
      <CardContent>
        <fieldset disabled={pending} className="space-y-6">
          <section className="space-y-3">
            <ToggleRow
              id="quiet"
              label={t("quietHoursEnabled")}
              checked={state.quietHoursEnabled}
              onCheckedChange={(v: boolean) => setState((s) => ({ ...s, quietHoursEnabled: v }))}
            />
            {state.quietHoursEnabled ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <TimeField
                  id="quietStart"
                  label={t("quietStart")}
                  value={state.quietStart ?? ""}
                  onChange={(v: string) => setState((s) => ({ ...s, quietStart: v || null }))}
                />
                <TimeField
                  id="quietEnd"
                  label={t("quietEnd")}
                  value={state.quietEnd ?? ""}
                  onChange={(v: string) => setState((s) => ({ ...s, quietEnd: v || null }))}
                />
              </div>
            ) : null}
            <ToggleRow
              id="quietCritical"
              label={t("quietAllowCritical")}
              checked={state.quietAllowCritical}
              onCheckedChange={(v: boolean) => setState((s) => ({ ...s, quietAllowCritical: v }))}
            />
          </section>
          <section className="space-y-3 border-t pt-4">
            <ToggleRow
              id="surge"
              label={t("surgeEnabled")}
              checked={state.surgeEnabled}
              onCheckedChange={(v: boolean) => setState((s) => ({ ...s, surgeEnabled: v }))}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="surgeThreshold">{t("surgeThreshold")}</Label>
                <Input
                  id="surgeThreshold"
                  type="number"
                  min={2}
                  max={100}
                  className="min-h-11 tabular-nums"
                  value={state.surgeThreshold}
                  onChange={(e) => setState((s) => ({ ...s, surgeThreshold: Number(e.target.value) }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="surgeWindow">{t("surgeWindow")}</Label>
                <Input
                  id="surgeWindow"
                  type="number"
                  min={60}
                  max={3600}
                  className="min-h-11 tabular-nums"
                  value={state.surgeWindowSeconds}
                  onChange={(e) => setState((s) => ({ ...s, surgeWindowSeconds: Number(e.target.value) }))}
                />
              </div>
            </div>
          </section>
          <Button type="button" className="min-h-11 cursor-pointer" onClick={save}>
            {pending ? tCommon("saving") : tCommon("save")}
          </Button>
        </fieldset>
      </CardContent>
    </Card>
  );
}

function ToggleRow(props: { id: string; label: string; checked: boolean; onCheckedChange: (v: boolean) => void }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-3">
      <Label htmlFor={props.id}>{props.label}</Label>
      <input
        id={props.id}
        type="checkbox"
        className="size-5 cursor-pointer accent-[hsl(var(--tenant-accent))]"
        checked={props.checked}
        onChange={(e) => props.onCheckedChange(e.target.checked)}
      />
    </div>
  );
}

function TimeField(props: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={props.id}>{props.label}</Label>
      <Input id={props.id} type="time" className="min-h-11 tabular-nums" value={props.value} onChange={(e) => props.onChange(e.target.value)} />
    </div>
  );
}