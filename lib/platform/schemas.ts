/** Super-admin control plane inputs. Client-safe. Every mutation needs a reason (audited). */
import { z } from "zod";

import { SECURITY_EVENT_CATEGORIES, SECURITY_EVENT_STATUSES } from "../security/event-types.ts";

const uuid = z.guid();
export const reasonSchema = z.string().trim().min(5, "reason_required").max(500);
export const QUOTA_METRICS = ["skus", "monthly_orders", "warehouses", "channels", "pos_registers", "seats", "metered_messages", "ai_credits"] as const;
export const TENANT_STATES = ["active", "past_due", "trialing", "trial_expired", "suspended", "canceled", "none"] as const;
export const FAILURE_KINDS = ["sync_job", "webhook", "notification"] as const;

export const adminPlanChangeSchema = z
  .object({ tenantId: uuid, planCode: z.string().regex(/^[a-z0-9_-]{1,60}$/), allowOverLimit: z.boolean().default(false), reason: reasonSchema })
  .strict();
export const quotaOverrideSchema = z
  .object({ tenantId: uuid, metric: z.enum(QUOTA_METRICS), mode: z.enum(["set", "unlimited", "clear"]), limit: z.number().int().min(0).max(1_000_000_000).nullish(), reason: reasonSchema })
  .strict()
  .refine((v) => (v.mode === "set") === (typeof v.limit === "number"), { path: ["limit"], message: "required" });
export const aiCreditGrantSchema = z
  .object({
    tenantId: uuid,
    credits: z.number().int().min(1).max(1_000_000),
    reason: reasonSchema,
    /** One key per intended grant: a retry with the same key never adds credits twice. */
    requestKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$/),
  })
  .strict();
export const sandboxModeSchema = z.object({ tenantId: uuid, sandboxMode: z.boolean(), reason: reasonSchema }).strict();
export const tenantSuspendSchema = z.object({ tenantId: uuid, suspend: z.boolean(), reason: reasonSchema }).strict();
export const featureFlagSchema = z
  .object({
    /** null = platform-wide default. */
    tenantId: uuid.nullable(),
    flagKey: z.string().regex(/^[a-z][a-z0-9_]{1,59}$/),
    /** null = remove (inherit the platform value, then "on"). */
    enabled: z.boolean().nullable(),
    reason: reasonSchema,
  })
  .strict();
export const requeueSchema = z.object({ kind: z.enum(["sync_job", "notification"]), id: uuid, reason: reasonSchema }).strict();
export const impersonationStartSchema = z.object({ tenantId: uuid, reason: reasonSchema }).strict();

const page = { page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1), pageSize: z.coerce.number().int().min(1).max(100).default(25).catch(25) };
export const tenantFiltersSchema = z.object({
  q: z.string().trim().max(120).optional().catch(undefined),
  state: z.enum(TENANT_STATES).optional().catch(undefined),
  plan: z.string().regex(/^[a-z0-9_-]{1,60}$/).optional().catch(undefined),
  ...page,
});
export const failureFiltersSchema = z.object({ kind: z.enum(FAILURE_KINDS).default("sync_job").catch("sync_job"), tenantId: uuid.optional().catch(undefined), ...page });
export const platformAuditFiltersSchema = z.object({
  tenantId: uuid.optional().catch(undefined),
  actionPrefix: z.string().regex(/^[a-z_.]{1,60}$/).optional().catch(undefined),
  ...page,
});
/** Zod knows the calendar, but also the year 0, which Postgres refuses. */
const day = z.iso.date().refine((d) => d >= "2000-01-01").optional().catch(undefined);
const securityFilters = {
  category: z.enum(SECURITY_EVENT_CATEGORIES).optional().catch(undefined),
  status: z.enum(SECURITY_EVENT_STATUSES).optional().catch(undefined),
  /** Days in UTC, both included. */
  from: day,
  to: day,
  ...page,
};
/** Workspace list. A tenant is never a filter there: it comes from the session. */
export const securityEventFiltersSchema = z.object(securityFilters);
export const platformSecurityFiltersSchema = z.object({
  ...securityFilters,
  tenantId: uuid.optional().catch(undefined),
  /** Only events that belong to no workspace, e.g. sign-ins with an unknown address. */
  unassigned: z.stringbool().or(z.boolean()).default(false).catch(false),
});
export const platformPageSchema = z.object(page);
