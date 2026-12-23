"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState, useTransition, type ReactNode } from "react";

import { saveAlertRuleAction } from "@/app/(dashboard)/settings/notifications/actions";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import { CHANNEL_LABEL_KEY } from "@/lib/notifications/client-display";
import type { AlertRuleDTO } from "@/lib/notifications/queries";
import { NOTIFICATION_CHANNELS, type NotificationChannel } from "@/lib/notifications/events";
import { TENANT_ROLES, type MembershipRole } from "@/types";

/** A saved rule, or the default for an event with no row yet (no `updatedAt`). */
export type AlertRuleDraft = Omit<AlertRuleDTO, "id" | "updatedAt"> & { updatedAt?: string };

export function AlertRuleDrawer({
  rule,
  open,
  onOpenChange,
}: {
  rule: AlertRuleDraft | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations("alerts");
  const tCommon = useTranslations("common");
  const tRoles = useTranslations("roles");
  const router = useRouter();
  const reportError = useActionErrorToast();
  const [pending, startTransition] = useTransition();
  const [draft, setDraft] = useState<AlertRuleDraft | null>(rule);

  useEffect(() => {
    setDraft(rule);
  }, [rule]);

  if (!draft) return null;

  function toggleChannel(ch: NotificationChannel, on: boolean) {
    setDraft((d) => {
      if (!d) return d;
      const set = new Set(d.channels);
      if (on) set.add(ch);
      else set.delete(ch);
      return { ...d, channels: [...set] };
    });
  }

  function toggleRole(role: string, on: boolean) {
    setDraft((d) => {
      if (!d) return d;
      const set = new Set(d.audienceRoles);
      if (on) set.add(role);
      else set.delete(role);
      return { ...d, audienceRoles: [...set] };
    });
  }

  function save() {
    const payload = draft;
    if (!payload) return;
    startTransition(async () => {
      const result = await saveAlertRuleAction({
        eventType: payload.eventType,
        enabled: payload.enabled,
        inApp: payload.inApp,
        channels: payload.channels as NotificationChannel[],
        audienceRoles: payload.audienceRoles as MembershipRole[],
        bypassQuietHours: payload.bypassQuietHours,
        expectedUpdatedAt: payload.updatedAt,
      });
      if (result.ok) {
        router.refresh();
        onOpenChange(false);
        toastSuccess(tCommon("saved"));
      } else {
        if (result.error === "stale") router.refresh(); // reload so a retry is not stale again
        reportError(result);
      }
    });
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 sm:max-w-lg">
        <SheetHeader className="space-y-1 pr-14 text-left">
          <SheetTitle>{t(`eventTypes.${draft.eventType}` as "eventTypes.order.created")}</SheetTitle>
          <SheetDescription>{t("ruleDrawerSubtitle")}</SheetDescription>
        </SheetHeader>
        <div className="flex-1 overflow-y-auto py-4">
          <fieldset disabled={pending} className="space-y-5">
            <ToggleRow id="enabled" label={t("ruleEnabled")} checked={draft.enabled} onCheckedChange={(v) => setDraft((d) => (d ? { ...d, enabled: v } : d))} />
            <ToggleRow id="inApp" label={t("ruleInApp")} checked={draft.inApp} onCheckedChange={(v) => setDraft((d) => (d ? { ...d, inApp: v } : d))} />
            <ToggleRow
              id="bypass"
              label={t("ruleBypassQuiet")}
              checked={draft.bypassQuietHours}
              onCheckedChange={(v) => setDraft((d) => (d ? { ...d, bypassQuietHours: v } : d))}
            />
            <FieldGroup title={t("ruleChannels")}>
              {NOTIFICATION_CHANNELS.map((ch) => (
                <label key={ch} className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                  <input type="checkbox" className="size-4 cursor-pointer" checked={draft.channels.includes(ch)} onChange={(e) => toggleChannel(ch, e.target.checked)} />
                  {t(CHANNEL_LABEL_KEY[ch])}
                </label>
              ))}
            </FieldGroup>
            <FieldGroup title={t("ruleAudience")}>
              {TENANT_ROLES.map((role) => (
                <label key={role} className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
                  <input type="checkbox" className="size-4 cursor-pointer" checked={draft.audienceRoles.includes(role)} onChange={(e) => toggleRole(role, e.target.checked)} />
                  {tRoles(role)}
                </label>
              ))}
            </FieldGroup>
          </fieldset>
        </div>
        <div className="border-t pt-4">
          <Button type="button" className="min-h-11 w-full cursor-pointer" disabled={pending} onClick={save}>
            {pending ? tCommon("saving") : tCommon("save")}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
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

function FieldGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">{title}</p>
      <div className="space-y-1">{children}</div>
    </div>
  );
}