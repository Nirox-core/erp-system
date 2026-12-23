/** Control-plane DTOs (client-safe; platform staff only). Money and rates are strings, never floats. */
import type { FAILURE_KINDS, QUOTA_METRICS, TENANT_STATES } from "./schemas.ts";

export type TenantState = (typeof TENANT_STATES)[number];
export type QuotaMetric = (typeof QUOTA_METRICS)[number];
export type FailureKind = (typeof FAILURE_KINDS)[number];
export type Paged<T> = { totalRows: number; rows: T[] };

export type PlatformKpis = {
  /** One row per billing currency: amounts in different currencies are never added up. */
  revenue: { currency: string; mrr: string; arr: string; tenants: number }[];
  tenants: Record<"total" | "active" | "trialing" | "trialExpired" | "pastDue" | "suspended" | "canceled" | "internal" | "sandboxBilling" | "new30d", number>;
  trialConversion: { windowDays: number; started: number; converted: number; ratePct: string | null };
  churn: { windowDays: number; canceled: number; opening: number; ratePct: string | null };
  failures24h: { syncJobs: number; webhooks: number; notifications: number };
};

export type PlatformTenantRow = {
  id: string;
  name: string;
  slug: string;
  countryCode: string | null;
  currency: string | null;
  state: TenantState;
  planCode: string | null;
  planName: string | null;
  isInternal: boolean;
  provider: string | null;
  sandboxMode: boolean;
  trialEndsAt: string | null;
  suspendedAt: string | null;
  createdAt: string;
  members: number;
  hasOverrides: boolean;
};

export type PlatformTenantDetail = {
  tenant: {
    tenantId: string;
    name: string;
    slug: string;
    countryCode: string | null;
    currency: string | null;
    sandboxMode: boolean;
    createdAt: string;
    suspendedAt: string | null;
    onboarded: boolean;
    subscriptionId: string | null;
    planCode: string | null;
    planName: string | null;
    isInternal: boolean;
    subscriptionStatus: string | null;
    provider: string | null;
    trialEndsAt: string | null;
    state: TenantState;
  };
  /** limit null = unlimited. */
  usage: { metric: QuotaMetric; used: number; planLimit: number | null; overridden: boolean; limit: number | null; reason: string | null }[];
  featureFlags: { key: string; tenantValue: boolean | null; platformValue: boolean | null; effective: boolean }[];
  members: { userId: string; email: string; fullName: string | null; role: string }[];
  /** False when a platform admin is a member of the workspace. */
  canImpersonate: boolean;
  connections: { channel: string; status: string; sandbox: boolean }[];
};

export type PlanOption = { code: string; name: string; tierRank: number; isInternal: boolean };
export type PlatformFlag = { key: string; platformValue: boolean | null; updatedAt: string | null; tenantsOn: number; tenantsOff: number };

export type PlatformFailure = {
  id: string;
  tenantId: string;
  tenantName: string;
  label: string;
  source: string | null;
  status: string;
  attempts: number;
  errorCode: string | null;
  failedAt: string;
  retryable: boolean;
};

type UsageCounts = {
  meteredUsed: number; whatsapp: number; sms: number; simulated: number; messages: number;
  /** aiCredits: used this month. aiRefunded / aiSimulated are part of aiRequests. aiBonus: credits granted by an admin. */
  aiCredits: number; aiRequests: number; aiRefunded: number; aiSimulated: number; aiTokens: number; aiBonus: number;
};
export type AiCreditGrantResult = { tenantId: string; granted: number; bonus: number; used: number; remaining: number | null; unlimited: boolean; replayed: boolean };
export type PlatformUsage = {
  periodStart: string;
  totals: UsageCounts;
  totalRows: number;
  /** aiLimit: monthly credits from the plan or override; null = unlimited. */
  rows: ({ id: string; name: string; meteredLimit: number | null; aiLimit: number | null } & UsageCounts)[];
};

export type PlatformAuditRow = {
  id: string;
  tenantId: string | null;
  tenantName: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  summary: string | null;
  status: string;
  actorType: string;
  actorEmail: string | null;
  oldValues: Record<string, unknown>;
  newValues: Record<string, unknown>;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type ImpersonationSessionRow = {
  id: string;
  tenantId: string;
  tenantName: string;
  actorEmail: string;
  reason: string;
  startedAt: string;
  expiresAt: string;
  endedAt: string | null;
  state: "active" | "expired" | "stopped" | "signed_out";
};

export type PlanChangeResult = {
  oldPlan: string;
  newPlan: string;
  oldStatus: string;
  newStatus: string;
  kind: "upgrade" | "downgrade" | "internal" | "leave_internal" | "reactivate";
  provider: string;
  /** The gateway subscription still bills the old plan: change it there as well. */
  billingSyncRequired: boolean;
  overLimit: QuotaMetric[];
};
