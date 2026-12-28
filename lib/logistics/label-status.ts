/** Orders `labelStatus`: missing (no row), ready (row, never printed), printed (`printed_at` set). */
import { sql, type SQL } from "drizzle-orm";

export const LABEL_STATUSES = ["missing", "ready", "printed"] as const;
export type LabelStatus = (typeof LABEL_STATUSES)[number];

export function isLabelStatus(value: unknown): value is LabelStatus {
  return typeof value === "string" && (LABEL_STATUSES as readonly string[]).includes(value);
}

/** SQL for `orders o`. Values are allowlisted by the search registry before they reach here. */
export function labelStatusSql(values: readonly string[]): SQL {
  const parts = values.map((value) => {
    if (value === "missing") {
      return sql`not exists (select 1 from public.order_labels l where l.tenant_id = o.tenant_id and l.order_id = o.id)`;
    }
    if (value === "ready") {
      return sql`exists (select 1 from public.order_labels l where l.tenant_id = o.tenant_id and l.order_id = o.id and l.printed_at is null)`;
    }
    return sql`exists (select 1 from public.order_labels l where l.tenant_id = o.tenant_id and l.order_id = o.id and l.printed_at is not null)`;
  });
  return parts.length === 1 ? parts[0]! : sql`(${sql.join(parts, sql` or `)})`;
}

export function labelStatusOf(row: { printed_at: unknown } | null): LabelStatus {
  if (!row) return "missing";
  return row.printed_at ? "printed" : "ready";
}
