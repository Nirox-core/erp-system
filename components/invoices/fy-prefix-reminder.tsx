"use client";

import { X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useRef, useState, useTransition } from "react";

import { confirmFiscalYearPrefixesAction } from "@/app/(dashboard)/invoices/actions";
import { FieldError } from "@/components/catalog/field-hint";
import { useActionMessage } from "@/components/settings/use-action-message";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toastSuccess, useActionErrorToast } from "@/components/ui/toaster";
import type { ActionFailure } from "@/lib/db/errors";
import { formatDate } from "@/lib/format";
import { fiscalYearPrefixesSchema } from "@/lib/orders/schemas";
import type { FyPrefixReminder } from "@/lib/tax/indian-fy";

/** 1 April (India): shown above every page until somebody confirms the prefixes of the new financial year. */
export function FyPrefixBanner({ reminder }: { reminder: FyPrefixReminder }) {
  const t = useTranslations("fyPrefix");
  return (
    <Alert className="border-amber-600/40 mx-auto mb-4 flex max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2 print:hidden">
      <span className="min-w-0 tabular-nums">{t("banner", { year: reminder.targetFy })}</span>
      <FyPrefixConfirm reminder={reminder} label={t("bannerCta")} />
    </Alert>
  );
}

/** The button and its dialog. */
export function FyPrefixConfirm({ reminder, label }: { reminder: FyPrefixReminder; label: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <DialogTrigger asChild>
          <Button type="button" variant="outline" className="min-h-11">{label}</Button>
        </DialogTrigger>
        <DialogContent className="flex max-h-[80dvh] flex-col">
          {/* Starts over when the list to confirm changes (confirmed in another tab, or a new year). */}
          <ConfirmForm
            key={`${reminder.targetFy}|${reminder.unconfirmedSeries.map((s) => `${s.seriesKey}=${s.prefix}`).join("|")}`}
            reminder={reminder}
            onBusy={setBusy}
            onClose={() => setOpen(false)}
          />
        </DialogContent>
      </Dialog>
  );
}

function ConfirmForm({ reminder, onBusy, onClose }: { reminder: FyPrefixReminder; onBusy: (busy: boolean) => void; onClose: () => void }) {
  const t = useTranslations("fyPrefix");
  const tCommon = useTranslations("common");
  const message = useActionMessage();
  const reportError = useActionErrorToast();
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [prefixes, setPrefixes] = useState<Record<string, string>>(() =>
    Object.fromEntries(reminder.unconfirmedSeries.map((s) => [s.seriesKey, reminder.suggestedPrefixes[s.seriesKey] ?? s.prefix]))
  );
  const [error, setError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const form = useRef<HTMLFormElement>(null);
  const [failures, setFailures] = useState(0);
  useEffect(() => {
    if (failures > 0) (form.current?.querySelector<HTMLElement>("[aria-invalid=true]") ?? form.current?.querySelector<HTMLElement>("[role=alert]"))?.focus();
  }, [failures]);
  const early = reminder.targetFy !== reminder.currentFy;
  const date = formatDate(reminder.effectiveFrom, locale, "UTC");

  function explain(failure: ActionFailure): string {
    if (failure.error === "duplicate") return t("prefixTaken");
    if (failure.fieldErrors?.prefix_too_long) return t("prefixTooLong");
    if (failure.fieldErrors?.fiscal_year || failure.fieldErrors?.series_key) return t("changed");
    return message(failure);
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending) return;
    setError(null);
    setRowErrors({});
    const series = reminder.unconfirmedSeries.map((s) => ({ seriesKey: s.seriesKey, prefix: prefixes[s.seriesKey] ?? "" }));
    const payload = { fiscalYear: reminder.targetFy, series };
    const parsed = fiscalYearPrefixesSchema.safeParse(payload);
    if (!parsed.success) {
      const rows: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const row = typeof issue.path[1] === "number" ? series[issue.path[1]] : undefined;
        if (row) rows[row.seriesKey] ??= issue.message === "duplicate" ? t("prefixTwice") : t("prefixInvalid");
      }
      setRowErrors(rows);
      setError(t("fixFields"));
      setFailures((n) => n + 1);
      return;
    }
    onBusy(true);
    startTransition(async () => {
      try {
        const result = await confirmFiscalYearPrefixesAction(payload);
        if (!result.ok) {
          setError(explain(result));
          setFailures((n) => n + 1);
          reportError(result);
          return;
        }
        toastSuccess(early ? t("savedEarly", { year: reminder.targetFy, date }) : t("saved", { year: reminder.targetFy }));
        onClose();
        router.refresh();
      } finally {
        onBusy(false);
      }
    });
  }

  return (
    <form ref={form} onSubmit={submit} noValidate className="flex min-h-0 flex-col">
      <div className="relative space-y-1 border-b p-4 pr-14">
        <DialogTitle className="text-base font-semibold">{t("title")}</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">{t("subtitle")}</DialogDescription>
        <button
          type="button"
          disabled={pending}
          onClick={onClose}
          className="absolute right-1.5 top-1.5 inline-flex size-11 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
        >
          <X className="size-4" aria-hidden="true" />
          <span className="sr-only">{tCommon("close")}</span>
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <dl className="grid grid-cols-2 gap-3 rounded-md border p-3 text-sm sm:grid-cols-3">
          {([["current", reminder.currentFy], ["target", reminder.targetFy], ["from", date]] as const).map(([key, value]) => (
            <div key={key}>
              <dt className="text-xs text-muted-foreground">{t(key)}</dt>
              <dd className="font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm">{early ? t("explainEarly", { date }) : t("explainNow", { year: reminder.targetFy, date })}</p>
        {error ? <Alert variant="destructive" tabIndex={-1}>{error}</Alert> : null}
        <fieldset disabled={pending} className="min-w-0 space-y-3">
          {reminder.unconfirmedSeries.map((s) => (
            <div key={s.seriesKey} className="space-y-1.5">
              <Label htmlFor={`fy-${s.seriesKey}`}>{t(`series.${s.seriesKey}`)}</Label>
              <Input
                id={`fy-${s.seriesKey}`}
                autoComplete="off"
                maxLength={16}
                value={prefixes[s.seriesKey] ?? ""}
                onChange={(e) => {
                  const value = e.target.value;
                  setPrefixes((prev) => ({ ...prev, [s.seriesKey]: value }));
                  setRowErrors((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== s.seriesKey)));
                }}
                className="min-h-11 font-mono tabular-nums"
                aria-invalid={rowErrors[s.seriesKey] ? true : undefined}
                aria-describedby={rowErrors[s.seriesKey] ? `fy-${s.seriesKey}-error fy-${s.seriesKey}-now` : `fy-${s.seriesKey}-now`}
              />
              <FieldError id={`fy-${s.seriesKey}-error`} messages={rowErrors[s.seriesKey] ? [rowErrors[s.seriesKey]!] : undefined} />
              <p id={`fy-${s.seriesKey}-now`} className="text-xs text-muted-foreground">
                {t.rich("now", { prefix: s.prefix, year: s.confirmedFy, code: (chunks) => <span className="font-mono tabular-nums">{chunks}</span> })}
              </p>
            </div>
          ))}
        </fieldset>
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t p-4">
        <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onClose}>{tCommon("cancel")}</Button>
        <Button type="submit" className="min-h-11" disabled={pending}>{pending ? tCommon("saving") : t("confirm")}</Button>
      </div>
    </form>
  );
}
