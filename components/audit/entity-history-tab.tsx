import { getLocale, getTranslations } from "next-intl/server";

import { ActorName } from "@/components/audit/actor-name";
import { FieldChanges } from "@/components/audit/field-changes";
import { AuditLogForbiddenError, listEntityHistory } from "@/lib/audit/query";
import { formatDateTime } from "@/lib/format";
import { getShellData } from "@/lib/tenant/queries";

/**
 * Who changed what, for the Product, Order, Quotation, Supplier, B2B account, Shipment and other drawers.
 * Role checks, names and cost / margin / order money stripping happen in listEntityHistory.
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
    const timeZone = tenant.timezone ?? "UTC";
    const rows = await listEntityHistory(entityType, entityId);
    return (
      <section aria-label={t("label")} className="space-y-2">
        <h2 className="text-sm font-medium">{t("title")}</h2>
        <ol className="space-y-2">
          {rows.length === 0 ? (
            <li className="text-sm text-muted-foreground">{t("empty")}</li>
          ) : (
            rows.map((row) => (
              <li key={row.id} className="space-y-1.5 rounded-md border border-border p-3">
                <p className="break-words text-sm">{row.summary ?? row.action}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  <ActorName actor={row.actor} />
                  {" · "}
                  <time dateTime={row.createdAt}>{formatDateTime(row.createdAt, locale, timeZone)}</time>
                  {" · "}
                  {row.status}
                </p>
                <FieldChanges before={row.oldValues} after={row.newValues} timeZone={timeZone} />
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
