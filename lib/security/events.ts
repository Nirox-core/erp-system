import "server-only";

import { sql } from "drizzle-orm";

import { AuditLogForbiddenError } from "@/lib/audit/query";
import { requirePagePermission } from "@/lib/auth/guards";
import { withSessionTenant } from "@/lib/db/pool";
import { rpcDto } from "@/lib/db/json";
import type { FilterInput } from "@/lib/filter-input";
import type { Paged } from "@/lib/platform/dto";
import { securityEventFiltersSchema } from "@/lib/platform/schemas";

import type { SecurityEvent, SecuritySummary } from "./event-types";

/**
 * Security events of the current workspace, newest first, with counts for the last 24 hours and 7 days. Owners only, checked
 * twice: requirePagePermission() (session, second step, role; a refusal is logged) and the role Postgres derives itself
 * for this transaction. RLS limits the rows to the workspace. The counts ignore the filters. What an operator wrote as a reason
 * is for the platform only.
 */
export async function listSecurityEvents(
  filters: FilterInput<typeof securityEventFiltersSchema> = {}
): Promise<Paged<SecurityEvent> & { summary: SecuritySummary }> {
  const session = await requirePagePermission("security.events", "security.events");
  const f = securityEventFiltersSchema.parse(filters);
  return withSessionTenant(session, async (tx) => {
    const gate = await tx.execute<{ role: string }>(sql`select app.current_role() as role`);
    if (gate[0]?.role !== "tenant_admin") throw new AuditLogForbiddenError();
    const rows = await tx.execute<{ r: unknown }>(sql`
      with found as (
        select a.*, count(*) over () as total_rows from public.audit_logs a
        where a.tenant_id = app.current_tenant_id()
          and a.action = any (app.security_event_actions(${f.category ?? null}))
          and (${f.status ?? null}::text is null or a.status = ${f.status ?? null})
          and (${f.from ?? null}::date is null or a.created_at >= ${f.from ?? null}::date::timestamp at time zone 'UTC')
          and (${f.to ?? null}::date is null or a.created_at < (${f.to ?? null}::date + 1)::timestamp at time zone 'UTC')
        order by a.created_at desc, a.id
        limit ${f.pageSize}::int offset ${(f.page - 1) * f.pageSize}::int
      ), week as (
        select a.action, a.created_at >= now() - interval '24 hours' as today, app.security_event_weight(a.metadata) as n
        from public.audit_logs a
        where a.tenant_id = app.current_tenant_id() and a.action = any (app.security_event_actions())
          and a.created_at >= now() - interval '7 days'
      )
      select jsonb_build_object(
        'total_rows', coalesce((select max(total_rows) from found), 0),
        'summary', (select jsonb_build_object(
          'failed_sign_ins_24h', coalesce(sum(n) filter (where action = 'auth.login_failed' and today), 0),
          'failed_sign_ins_7d', coalesce(sum(n) filter (where action = 'auth.login_failed'), 0),
          'blocked_sign_ins_24h', coalesce(sum(n) filter (where action = 'auth.sign_in_rate_limited' and today), 0),
          'blocked_sign_ins_7d', coalesce(sum(n) filter (where action = 'auth.sign_in_rate_limited'), 0),
          'role_changes_7d', count(*) filter (where action in ('member.role_changed', 'member.removed')),
          'key_changes_7d', count(*) filter (where app.security_event_category(action) = 'keys'),
          'support_sessions_7d', count(*) filter (where action = 'impersonation.started')) from week),
        'rows', coalesce((select jsonb_agg(jsonb_build_object(
            'id', h.id, 'category', app.security_event_category(h.action), 'action', h.action, 'status', h.status,
            'entity_type', h.entity_type, 'entity_id', h.entity_id, 'actor_type', h.actor_type,
            'actor_email', u.email, 'account_email', app.security_event_account(h.id), 'ip', h.metadata->>'ip', 'user_agent', h.metadata->>'user_agent',
            'details', app.security_event_details(h.old_values, h.new_values,
              case when h.action in ('impersonation.started', 'auth.mfa_reset_by_operator') then h.metadata - 'reason' else h.metadata end), 'created_at', h.created_at)
            order by h.created_at desc, h.id)
          from found h
          left join public.users u on u.id = h.actor_user_id), '[]'::jsonb)) as r`);
    return rpcDto(rows[0]?.r, "security.events");
  });
}
