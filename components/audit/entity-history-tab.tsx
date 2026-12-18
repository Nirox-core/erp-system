import { getLocale, getTranslations } from "next-intl/server";

import { AuditLogForbiddenError, listEntityHistory } from "@/lib/audit/query";
import { formatDateTime } from "@/lib/format";
import { getShellData } from "@/lib/tenant/queries";

/**
 * Compact history for Product, Order, Quotation, Invoice, and Customer 360 drawers.
 * Role checks and cost/margin stripping happen in listEntityHistory.
 */
export async function EntityHistoryTab({
  entityType,
  entityId,
}: {
  entityType: string;
  entityId: string;
}) {
  const [t, locale] = await Promise.all([getTranslations("history"), getLocale()]);
  try {
    const { tenant } = await getShellData();
    const rows = await listEntityHistory(entityType, entityId);
    return (
      <section aria-label={t("label")} className="space-y-2">
        <h2 className="text-sm font-medium">{t("title")}</h2>
        <ol className="space-y-2">
          {rows.length === 0 ? (
            <li className="text-sm text-muted-foreground">{t("empty")}</li>
          ) : (
            rows.map((row) => (
              <li key={row.id} className="rounded-md border border-border p-3">
                <p className="text-sm">{row.summary ?? row.action}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  <time dateTime={row.createdAt}>{formatDateTime(row.createdAt, locale, tenant.timezone ?? "UTC")}</time>
                  {" · "}
                  {row.status}
                </p>
              </li>
            ))
          )}
        </ol>
      </section>
    );
  } catch (err) {
    if (err instanceof AuditLogForbiddenError) {
      return <p className="text-sm text-muted-foreground">{t("forbidden")}</p>;
    }
    throw err;
  }
}
