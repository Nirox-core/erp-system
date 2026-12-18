"use client";

import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { saveActivityAction } from "@/app/(dashboard)/crm/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { useActionErrorToast } from "@/components/ui/toaster";
import type { ActivityDto } from "@/lib/crm/dto";
import { ACTIVITY_TYPES } from "@/lib/crm/schemas";
import { formatDateTime } from "@/lib/format";

function activityLabel(t: ReturnType<typeof useTranslations<"crm">>, type: string): string {
  switch (type) {
    case "call":
      return t("activityCall");
    case "email":
      return t("activityEmail");
    case "meeting":
      return t("activityMeeting");
    case "whatsapp":
      return t("activityWhatsapp");
    case "note":
      return t("activityNote");
    case "task":
      return t("activityTask");
    default:
      return type;
  }
}

function toIso(value: string): string | null {
  if (!value.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function ActivityPanel({
  activities,
  leadId,
  dealId,
  b2bAccountId,
  quotationId,
  canManage,
  timeZone,
}: {
  activities: ActivityDto[];
  leadId: string | null;
  dealId: string | null;
  b2bAccountId: string | null;
  quotationId: string | null;
  canManage: boolean;
  timeZone: string;
}) {
  const t = useTranslations("crm");
  const tCommon = useTranslations("common");
  const locale = useLocale();
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function explain(code: string): string {
    switch (code) {
      case "required":
        return t("validationRequired");
      case "invalid_date":
        return t("validationDate");
      default:
        return code;
    }
  }

  return (
    <section className="space-y-3" aria-label={t("activities")}>
      <h3 className="text-sm font-medium">{t("activities")}</h3>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      {activities.length === 0 ? <p className="text-sm text-muted-foreground">{t("noActivities")}</p> : null}
      <ol className="space-y-2">
        {activities.map((activity) => (
          <li key={activity.id} className="rounded-md border p-3 text-sm">
            <p className="font-medium">{activityLabel(t, activity.activityType)}</p>
            {activity.subject ? <p>{activity.subject}</p> : null}
            {activity.notes ? <p className="text-muted-foreground">{activity.notes}</p> : null}
            <p className="text-xs text-muted-foreground tabular-nums">
              <time dateTime={activity.createdAt}>{formatDateTime(activity.createdAt, locale, timeZone)}</time>
              {activity.dueAt ? (
                <>
                  {" · "}
                  {t("due")} <time dateTime={activity.dueAt}>{formatDateTime(activity.dueAt, locale, timeZone)}</time>
                </>
              ) : null}
              {activity.createdByName ? ` · ${activity.createdByName}` : null}
            </p>
            {canManage && !activity.completedAt ? (
              <Button
                type="button"
                variant="outline"
                className="mt-2 min-h-11 cursor-pointer"
                disabled={pending}
                onClick={() =>
                  startTransition(async () => {
                    const result = await saveActivityAction({
                      id: activity.id,
                      expectedUpdatedAt: activity.updatedAt,
                      activityType: activity.activityType as (typeof ACTIVITY_TYPES)[number],
                      subject: activity.subject,
                      notes: activity.notes,
                      dueAt: activity.dueAt,
                      completed: true,
                      leadId: activity.leadId,
                      dealId: activity.dealId,
                      b2bAccountId: activity.b2bAccountId,
                      quotationId: activity.quotationId,
                    });
                    if (!result.ok) {
                      setError(result.fieldErrors ? Object.values(result.fieldErrors).flat().filter(Boolean).map((code) => explain(String(code))).join(" ") || message(result) : message(result));
                      reportError(result);
                      return;
                    }
                    setError(null);
                    router.refresh();
                  })
                }
              >
                {t("complete")}
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
      {canManage ? (
        <form
          className="space-y-3 rounded-md border p-3"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const fd = new FormData(event.currentTarget);
            const activityType = String(fd.get("activityType") ?? "note");
            const subject = String(fd.get("subject") ?? "");
            const notes = String(fd.get("notes") ?? "");
            const dueRaw = String(fd.get("dueAt") ?? "");
            startTransition(async () => {
              const result = await saveActivityAction({
                activityType: activityType as (typeof ACTIVITY_TYPES)[number],
                subject,
                notes,
                dueAt: toIso(dueRaw),
                completed: false,
                leadId,
                dealId,
                b2bAccountId,
                quotationId,
              });
              if (!result.ok) {
                const fieldText = Object.values(result.fieldErrors ?? {})
                  .flat()
                  .filter((code): code is string => Boolean(code))
                  .map(explain)
                  .join(" ");
                setError(fieldText || message(result));
                reportError(result);
                return;
              }
              setError(null);
              form.reset();
              router.refresh();
            });
          }}
        >
          <fieldset className="space-y-3" disabled={pending}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="activity-type">{t("activityType")}</Label>
                <NativeSelect id="activity-type" name="activityType" className="min-h-11" defaultValue="call">
                  {ACTIVITY_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {activityLabel(t, type)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="activity-due">{t("activityDue")}</Label>
                <Input id="activity-due" name="dueAt" type="datetime-local" className="min-h-11 tabular-nums" />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="activity-subject">{t("activitySubject")}</Label>
              <Input id="activity-subject" name="subject" maxLength={200} className="min-h-11" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="activity-notes">{t("activityNotes")}</Label>
              <Textarea id="activity-notes" name="notes" maxLength={4000} />
            </div>
            <Button type="submit" className="min-h-11 cursor-pointer">
              {pending ? tCommon("saving") : t("logActivity")}
            </Button>
          </fieldset>
        </form>
      ) : null}
    </section>
  );
}
