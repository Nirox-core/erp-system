import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";

import { FyPrefixConfirm } from "@/components/invoices/fy-prefix-reminder";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDate } from "@/lib/format";
import { listDocumentSeries } from "@/lib/orders/queries";
import type { FyPrefixReminder } from "@/lib/tax/indian-fy";

/** India, admins and operations: the number series with their financial year, and the 1 April confirmation. */
export async function DocumentSeriesCard({ reminder, timeZone, canEdit }: { reminder: FyPrefixReminder; timeZone: string; canEdit: boolean }) {
  const [t, locale, series] = await Promise.all([getTranslations("fyPrefix"), getLocale(), listDocumentSeries()]);
  const unconfirmed = new Set<string>(reminder.unconfirmedSeries.map((s) => s.seriesKey));
  return (
    <Card className="shadow-none">
      <CardHeader>
        <CardTitle className="text-base">{t("settingsTitle")}</CardTitle>
        <CardDescription>{t("settingsSubtitle")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm ${reminder.needed ? "border-amber-600/40" : ""}`}>
          <p className="min-w-0 tabular-nums">{reminder.needed ? t("settingsNeeded", { year: reminder.targetFy }) : t("settingsDone", { year: reminder.targetFy })}</p>
          {reminder.needed ? <FyPrefixConfirm reminder={reminder} label={t("settingsCta")} /> : null}
        </div>
        {series.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("settingsEmpty")}</p>
        ) : (
          <ul className="divide-y rounded-md border">
            {series.map((s) => {
              const label = `series.${s.seriesKey}` as "series.tax_invoice";
              return (
                <li key={s.seriesKey} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="text-sm">{t.has(label) ? t(label) : s.seriesKey}</p>
                    <p className="text-xs tabular-nums text-muted-foreground">
                      <span className="font-mono">{s.prefix}</span> · {t("nextNumber", { number: s.nextNumber })}
                      {s.pendingPrefix ? <> · {t("pending", { prefix: s.pendingPrefix, date: formatDate(s.pendingFrom, locale, timeZone) })}</> : null}
                    </p>
                  </div>
                  {unconfirmed.has(s.seriesKey) ? (
                    <StatusBadge tone="warning">{t("notConfirmed")}</StatusBadge>
                  ) : s.fiscalYear ? (
                    <StatusBadge tone="neutral" className="tabular-nums">{t("confirmedFor", { year: s.fiscalYear })}</StatusBadge>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {canEdit ? (
          <Link href="/invoices" className="inline-flex min-h-11 items-center text-sm underline underline-offset-2">{t("settingsEdit")}</Link>
        ) : (
          <p className="text-xs text-muted-foreground">{t("settingsAdminOnly")}</p>
        )}
      </CardContent>
    </Card>
  );
}
