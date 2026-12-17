import { AuditLogForbiddenError, listEntityHistory } from "@/lib/audit/query";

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
  try {
    const rows = await listEntityHistory(entityType, entityId);
    return (
      <section aria-label="Change history" className="space-y-2">
        <h2 className="text-sm font-medium">History</h2>
        <ol className="space-y-2">
          {rows.length === 0 ? (
            <li className="text-sm text-muted-foreground">No history yet.</li>
          ) : (
            rows.map((row) => (
              <li key={row.id} className="rounded-md border border-border p-3">
                <p className="text-sm">{row.summary ?? row.action}</p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  <time dateTime={row.createdAt}>{row.createdAt}</time>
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
      return <p className="text-sm text-muted-foreground">History is not available for this role.</p>;
    }
    throw err;
  }
}
