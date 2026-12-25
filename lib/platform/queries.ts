import "server-only";

import { sql, type SQL } from "drizzle-orm";
import { cache } from "react";
import type { z } from "zod";

import { requirePlatformAdmin } from "@/lib/auth/guards";
import { rpcDto } from "@/lib/db/json";
import type { FilterInput } from "@/lib/filter-input";
import { withPlatformTransaction } from "@/lib/db/pool";

import type {
  ImpersonationSessionRow,
  Paged,
  PlanOption,
  PlatformAuditRow,
  PlatformFailure,
  PlatformFlag,
  PlatformKpis,
  PlatformTenantDetail,
  PlatformTenantRow,
  PlatformUsage,
} from "./dto";
import type { PlatformSecurityEvent, SecuritySummary } from "@/lib/security/event-types";

import { failureFiltersSchema, platformAuditFiltersSchema, platformPageSchema, platformSecurityFiltersSchema, tenantFiltersSchema } from "./schemas";

/**
 * Control-plane reads for /admin. Every call verifies the super admin twice: requirePlatformAdmin()
 * (anonymous -> sign-in, everyone else -> 403 with an audit row) and app.require_super_admin()
 * inside the RPC, from the verified token. Workspace data is only reachable through these RPCs.
 */
async function platformRead<T>(target: string, call: SQL): Promise<T> {
  const session = await requirePlatformAdmin(target);
  return withPlatformTransaction(session.accessToken, async (tx) => {
    const rows = await tx.execute<{ r: unknown }>(sql`select ${call} as r`);
    return rpcDto<T>(rows[0]?.r, target);
  });
}

const offset = (p: { page: number; pageSize: number }) => (p.page - 1) * p.pageSize;

export const getPlatformKpis = cache((): Promise<PlatformKpis> => platformRead("admin.kpis", sql`app.rpc_admin_kpis()`));

export async function listPlatformTenants(filters: FilterInput<typeof tenantFiltersSchema> = {}): Promise<Paged<PlatformTenantRow>> {
  const f = tenantFiltersSchema.parse(filters);
  return platformRead("admin.tenants", sql`app.rpc_admin_tenants(${f.q ?? null}, ${f.state ?? null}, ${f.plan ?? null}, ${f.pageSize}::int, ${offset(f)}::int)`);
}

/** Every plan tier, so upgrades and downgrades never depend on which plans the listed tenants hold. */
export async function listPlatformPlans(): Promise<PlanOption[]> {
  return platformRead("admin.plans", sql`app.rpc_admin_plans()`);
}

/** Throws OM002 for an unknown workspace; `tenantId` must already be a UUID. */
export async function getPlatformTenant(tenantId: string): Promise<PlatformTenantDetail> {
  return platformRead("admin.tenant", sql`app.rpc_admin_tenant_detail(${tenantId}::uuid)`);
}

export async function listPlatformFlags(): Promise<PlatformFlag[]> {
  return platformRead("admin.flags", sql`app.rpc_admin_feature_flags()`);
}

export async function listPlatformFailures(filters: z.input<typeof failureFiltersSchema> = {}): Promise<Paged<PlatformFailure>> {
  const f = failureFiltersSchema.parse(filters);
  return platformRead("admin.failures", sql`app.rpc_admin_failures(${f.kind}, ${f.tenantId ?? null}::uuid, ${f.pageSize}::int, ${offset(f)}::int)`);
}

export async function getPlatformUsage(filters: z.input<typeof platformPageSchema> = {}): Promise<PlatformUsage> {
  const f = platformPageSchema.parse(filters);
  return platformRead("admin.usage", sql`app.rpc_admin_usage(${f.pageSize}::int, ${offset(f)}::int)`);
}

export async function listPlatformAuditLogs(filters: z.input<typeof platformAuditFiltersSchema> = {}): Promise<Paged<PlatformAuditRow>> {
  const f = platformAuditFiltersSchema.parse(filters);
  return platformRead("admin.audit", sql`app.rpc_admin_audit_logs(${f.tenantId ?? null}::uuid, ${f.actionPrefix ?? null}, ${f.pageSize}::int, ${offset(f)}::int)`);
}

/** Security events of every workspace, and those that belong to none (sign-ins with an unknown address). */
export async function listPlatformSecurityEvents(
  filters: FilterInput<typeof platformSecurityFiltersSchema> = {}
): Promise<Paged<PlatformSecurityEvent> & { summary: SecuritySummary }> {
  const f = platformSecurityFiltersSchema.parse(filters);
  return platformRead(
    "admin.security",
    sql`app.rpc_admin_security_events(${f.category ?? null}, ${f.tenantId ?? null}::uuid, ${f.unassigned}::boolean, ${f.status ?? null},
      ${f.from ?? null}::date::timestamp at time zone 'UTC', (${f.to ?? null}::date + 1)::timestamp at time zone 'UTC', ${f.pageSize}::int, ${offset(f)}::int)`
  );
}

export async function listImpersonationSessions(filters: z.input<typeof platformPageSchema> = {}): Promise<Paged<ImpersonationSessionRow>> {
  const f = platformPageSchema.parse(filters);
  return platformRead("admin.impersonation", sql`app.rpc_admin_impersonation_sessions(${f.pageSize}::int, ${offset(f)}::int)`);
}
