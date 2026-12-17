import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { toCsv } from "@/lib/audit/csv";
import { logAction } from "@/lib/audit/log-action";
import { stripRestrictedFields } from "@/lib/audit/redact";
import { getServerSessionContext } from "@/lib/auth/server";
import { NoTenantSessionError, withTenant } from "@/lib/db";

export class AuditLogForbiddenError extends Error {
  constructor() {
    super("Not allowed to read the action log");
    this.name = "AuditLogForbiddenError";
  }
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const auditLogFiltersSchema = z.object({
  from: day.optional(),
  to: day.optional(),
  actor: z.string().uuid().optional(),
  action: z.string().trim().max(80).optional(),
  entityId: z.string().trim().max(120).optional(),
  status: z.enum(["success", "denied", "failed"]).optional(),
  q: z.string().trim().max(200).optional(),
});

export type AuditLogFilters = z.infer<typeof auditLogFiltersSchema>;

export type AuditLogRow = {
  id: string;
  action: string;
  entityType: string;
  entityId: string | null;
  summary: string | null;
  oldValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  actorType: string;
  actorUserId: string | null;
  status: string;
  createdAt: string;
};

type RawRow = {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  summary: string | null;
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  actor_type: string;
  actor_user_id: string | null;
  status: string;
  created_at: string | Date;
  role: string;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function mapRow(row: RawRow, hideCost: boolean): AuditLogRow {
  return {
    id: row.id,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    summary: row.summary,
    oldValues: stripRestrictedFields(asRecord(row.old_values), hideCost),
    newValues: stripRestrictedFields(asRecord(row.new_values), hideCost),
    actorType: row.actor_type,
    actorUserId: row.actor_user_id,
    status: row.status,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(row.created_at).toISOString(),
  };
}

function hideCostForRole(role: string): boolean {
  return role !== "tenant_admin" && role !== "operations_manager";
}

export async function requireAuditSession(): Promise<{ userId: string; tenantId: string }> {
  const session = await getServerSessionContext();
  if (!session.userId || !session.tenantId) {
    throw new AuditLogForbiddenError();
  }
  return { userId: session.userId, tenantId: session.tenantId };
}

export async function listAuditLogs(filters: AuditLogFilters): Promise<AuditLogRow[]> {
  await requireAuditSession();
  try {
    return await withTenant(async (tx) => {
      const gate = await tx.execute<{ allowed: boolean }>(sql`
        select app.can_read_settings_audit_log(app.current_role()) as allowed
      `);
      const allowed = gate[0]?.allowed === true;
      if (!allowed) throw new AuditLogForbiddenError();

      const rows = await tx.execute<RawRow>(sql`
        select
          id, action, entity_type, entity_id, summary, old_values, new_values,
          actor_type, actor_user_id, status, created_at, app.current_role() as role
        from public.audit_logs
        where app.settings_audit_action_visible(app.current_role(), action)
          and (${filters.from ?? null}::date is null or created_at >= ${filters.from ?? null}::date)
          and (${filters.to ?? null}::date is null or created_at < (${filters.to ?? null}::date + interval '1 day'))
          and (${filters.actor ?? null}::uuid is null or actor_user_id = ${filters.actor ?? null}::uuid)
          and (${filters.action ?? null}::text is null or action = ${filters.action ?? null})
          and (${filters.entityId ?? null}::text is null or entity_id = ${filters.entityId ?? null})
          and (${filters.status ?? null}::text is null or status = ${filters.status ?? null})
          and (
            ${filters.q ?? null}::text is null
            or strpos(lower(coalesce(summary, '')), lower(${filters.q ?? ""})) > 0
          )
        order by created_at desc
        limit 200
      `);
      const role = rows[0]?.role ?? "viewer";
      const hideCost = hideCostForRole(role);
      return rows.map((row) => mapRow(row, hideCost));
    });
  } catch (err) {
    if (err instanceof NoTenantSessionError) throw new AuditLogForbiddenError();
    throw err;
  }
}

export async function listEntityHistory(
  entityType: string,
  entityId: string
): Promise<AuditLogRow[]> {
  const parsedType = z.string().trim().min(1).max(80).regex(/^[a-z0-9_]+$/).parse(entityType);
  const parsedId = z.string().trim().min(1).max(120).parse(entityId);
  await requireAuditSession();
  try {
    return await withTenant(async (tx) => {
      const gate = await tx.execute<{ allowed: boolean; role: string }>(sql`
        select
          app.can_read_entity_history(app.current_role(), ${parsedType}) as allowed,
          app.current_role() as role
      `);
      const role = gate[0]?.role ?? "viewer";
      if (gate[0]?.allowed !== true) throw new AuditLogForbiddenError();
      const rows = await tx.execute<RawRow>(sql`
        select
          id, action, entity_type, entity_id, summary, old_values, new_values,
          actor_type, actor_user_id, status, created_at, app.current_role() as role
        from public.audit_logs
        where entity_type = ${parsedType}
          and entity_id = ${parsedId}
          and app.entity_history_action_visible(app.current_role(), action)
          and app.entity_history_assigned(entity_type, entity_id)
        order by created_at desc
        limit 50
      `);
      const hideCost = hideCostForRole(role);
      return rows.map((row) => mapRow(row, hideCost));
    });
  } catch (err) {
    if (err instanceof NoTenantSessionError) throw new AuditLogForbiddenError();
    throw err;
  }
}

/** Hard cap per export. One extra row is read to detect truncation. */
export const AUDIT_EXPORT_ROW_CAP = 5000;

export type AuditCsvExport = {
  csv: string;
  rowCount: number;
  truncated: boolean;
};

export async function exportAuditLogsCsv(filters: AuditLogFilters): Promise<AuditCsvExport> {
  await requireAuditSession();
  try {
    return await withTenant(async (tx) => {
      // Schema-qualified app.current_role(), not the built-in CURRENT_ROLE (the DB login role).
      const gate = await tx.execute<{ role: string }>(sql`
        select app.current_role() as role
      `);
      if (gate[0]?.role !== "tenant_admin") throw new AuditLogForbiddenError();
      const fetched = await listInside(tx, filters, AUDIT_EXPORT_ROW_CAP + 1);
      const truncated = fetched.length > AUDIT_EXPORT_ROW_CAP;
      const rows = truncated ? fetched.slice(0, AUDIT_EXPORT_ROW_CAP) : fetched;
      // Same transaction: if the log write fails, the export is not returned.
      await logAction(tx, {
        action: "audit_log.exported",
        entityType: "audit_log",
        summary: truncated
          ? `Action log CSV export truncated at ${AUDIT_EXPORT_ROW_CAP} rows`
          : "Action log CSV export",
        metadata: {
          row_count: rows.length,
          row_cap: AUDIT_EXPORT_ROW_CAP,
          truncated,
          filters,
        },
      });
      return { csv: toCsv(rows), rowCount: rows.length, truncated };
    });
  } catch (err) {
    if (err instanceof NoTenantSessionError) throw new AuditLogForbiddenError();
    throw err;
  }
}

async function listInside(
  tx: Parameters<Parameters<typeof withTenant>[0]>[0],
  filters: AuditLogFilters,
  limit: number
) {
  const rows = await tx.execute<RawRow>(sql`
    select
      id, action, entity_type, entity_id, summary, old_values, new_values,
      actor_type, actor_user_id, status, created_at, app.current_role() as role
    from public.audit_logs
    where app.settings_audit_action_visible(app.current_role(), action)
      and (${filters.from ?? null}::date is null or created_at >= ${filters.from ?? null}::date)
      and (${filters.to ?? null}::date is null or created_at < (${filters.to ?? null}::date + interval '1 day'))
      and (${filters.actor ?? null}::uuid is null or actor_user_id = ${filters.actor ?? null}::uuid)
      and (${filters.action ?? null}::text is null or action = ${filters.action ?? null})
      and (${filters.entityId ?? null}::text is null or entity_id = ${filters.entityId ?? null})
      and (${filters.status ?? null}::text is null or status = ${filters.status ?? null})
      and (
        ${filters.q ?? null}::text is null
        or strpos(lower(coalesce(summary, '')), lower(${filters.q ?? ""})) > 0
      )
    order by created_at desc
    limit ${limit}
  `);
  return rows.map((row) => mapRow(row, false));
}

export function parseAuditFilters(
  source: Record<string, string | string[] | undefined>
): AuditLogFilters {
  const one = (key: string) => {
    const value = source[key];
    return Array.isArray(value) ? value[0] : value;
  };
  const raw = {
    from: one("from") || undefined,
    to: one("to") || undefined,
    actor: one("actor") || undefined,
    action: one("action") || undefined,
    entityId: one("entityId") || undefined,
    status: one("status") || undefined,
    q: one("q") || undefined,
  };
  return auditLogFiltersSchema.parse(raw);
}
