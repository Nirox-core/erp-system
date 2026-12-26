import "server-only";

import { sql } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import { withTenant } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { selectFeed, selectLatestSeq, selectUnreadCount } from "@/lib/notifications/queries";
import { UNKNOWN_TAX_CODE } from "@/lib/tax/codes";
import { fyPrefixReminder, type FyPrefixReminder, type FySeriesState } from "@/lib/tax/indian-fy";
import { planSwitchBlockedReason, type CurrentPlan, type PlanSwitchBlockedReason } from "@/lib/tenant/plan-rules";
import { regimeUsesEori, regimeUsesHomeRegion, taxIdKindFor, type TaxIdKind } from "@/lib/tenant/tax-registration";
import { isMembershipRole, type MembershipRole } from "@/types";

export type TenantProfile = {
  id: string;
  name: string;
  slug: string;
  legalName: string | null;
  countryCode: string;
  baseCurrency: string | null;
  timezone: string | null;
  weightUnit: string | null;
  dimensionUnit: string | null;
  accentColor: string | null;
  logoPath: string | null;
  invoiceFooter: string | null;
  quoteFooter: string | null;
  sandboxMode: boolean;
};

export type ChannelStatus = {
  id: string;
  channel: string;
  region: string;
  status: string;
  sandbox: boolean;
  lastSyncAt: string | null;
};

export type NotificationItem = {
  id: string;
  seq: number;
  title: string;
  body: string | null;
  eventType: string;
  severity: "info" | "warning" | "critical";
  deepLink: string | null;
  isBatch: boolean;
  batchCount: number | null;
  createdAt: string;
  read: boolean;
};

export type ShellData = {
  tenant: TenantProfile;
  channels: ChannelStatus[];
  notifications: NotificationItem[];
  unreadCount: number;
  /** Alert cursor: `?after=` of /api/notifications/poll. */
  latestSeq: number;
  /** Live products whose tax code has no rate; 0 when not asked for and for roles that cannot fix them. */
  unknownTaxProducts: number;
  /** India, tenant_admin / operations_manager only; null for everyone else. */
  fyPrefixReminder: FyPrefixReminder | null;
};

type TenantRow = {
  id: string;
  name: string;
  slug: string;
  legal_name: string | null;
  country_code: string;
  base_currency: string | null;
  timezone: string | null;
  weight_unit: string | null;
  dimension_unit: string | null;
  accent_color: string | null;
  logo_path: string | null;
  invoice_footer: string | null;
  quote_footer: string | null;
  sandbox_mode: boolean;
};

const iso = (value: DbTimestamp | null): string | null => toIso(value);

function mapTenant(row: TenantRow): TenantProfile {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    legalName: row.legal_name,
    countryCode: row.country_code,
    baseCurrency: row.base_currency,
    timezone: row.timezone,
    weightUnit: row.weight_unit,
    dimensionUnit: row.dimension_unit,
    accentColor: row.accent_color,
    logoPath: row.logo_path,
    invoiceFooter: row.invoice_footer,
    quoteFooter: row.quote_footer,
    sandboxMode: row.sandbox_mode,
  };
}

const TENANT_COLUMNS = sql`
  id, name, slug, legal_name, country_code, base_currency, timezone, weight_unit,
  dimension_unit, accent_color, logo_path, invoice_footer, quote_footer, sandbox_mode`;

/** Number series for the 1 April reminder, read with the tenant row (no round trip of its own). */
const FY_SERIES_COLUMN = sql`
  case when country_code = 'IN' and app.current_role() in ('tenant_admin', 'operations_manager') then (
    select coalesce(json_agg(json_build_object('seriesKey', s.series_key, 'prefix', s.prefix, 'pendingPrefix', s.pending_prefix,
      'padding', s.padding, 'nextNumber', s.next_number::text, 'fiscalYear', s.fiscal_year_label, 'createdAt', s.created_at) order by s.series_key), '[]'::json)
    from public.invoice_number_series s where s.tenant_id = tenants.id
  ) end as fy_series`;
type FySeriesRow = { fy_series: FySeriesState[] | null };

const fyReminder = (row: TenantRow & FySeriesRow): FyPrefixReminder | null =>
  row.fy_series ? fyPrefixReminder(row.country_code, row.timezone, row.fy_series) : null;

/**
 * RLS scopes `tenants` to the verified context, so no id filter is accepted or needed. Pages that also
 * read the shell leave `countUnknownTax` off, so only the layout pays for the banner count.
 */
export async function getShellData(options: { countUnknownTax?: boolean } = {}): Promise<ShellData> {
  return withTenant(async (tx) => {
    // The banner count rides on this statement, so the shell makes no extra round trip for it.
    const unknownTaxProducts = options.countUnknownTax
      ? sql`case when app.current_role() in ('tenant_admin', 'operations_manager') then (
          select count(*)::int from public.products p where p.deleted_at is null and ${UNKNOWN_TAX_CODE}
        ) else 0 end`
      : sql`0`;
    const tenants = await tx.execute<TenantRow & FySeriesRow & { unknown_tax_products: number }>(sql`
      select ${TENANT_COLUMNS}, ${unknownTaxProducts} as unknown_tax_products, ${FY_SERIES_COLUMN} from public.tenants
    `);
    const tenant = tenants[0];
    if (!tenant) throw new Error("Tenant row not visible in verified context");

    const channels = await tx.execute<{
      id: string;
      channel: string;
      region: string;
      status: string;
      sandbox: boolean;
      last_sync_at: DbTimestamp | null;
    }>(sql`
      select id, channel, region, status, sandbox, last_sync_at
      from public.channel_connections
      order by channel, region
    `);

    // Phase 7: per-user read receipts (notification_reads) and audience RLS; surge members are
    // folded into their summary row.
    // Position first: an alert that commits between these reads is then picked up by the next check, not skipped.
    const latestSeq = await selectLatestSeq(tx);
    const notifications = await selectFeed(tx, { limit: 20 });
    const unreadCount = await selectUnreadCount(tx);

    return {
      tenant: mapTenant(tenant),
      channels: channels.map((c) => ({
        id: c.id,
        channel: c.channel,
        region: c.region,
        status: c.status,
        sandbox: c.sandbox,
        lastSyncAt: iso(c.last_sync_at),
      })),
      notifications: notifications.map((n) => ({
        id: n.id,
        seq: n.seq,
        title: n.title,
        body: n.body,
        eventType: n.eventType,
        severity: n.severity,
        deepLink: n.deepLink,
        isBatch: n.isBatch,
        batchCount: n.batchCount,
        createdAt: n.createdAt,
        read: n.read,
      })),
      unreadCount,
      latestSeq,
      unknownTaxProducts: tenant.unknown_tax_products,
      fyPrefixReminder: fyReminder(tenant),
    };
  });
}

export async function getChannelStatuses(): Promise<ChannelStatus[]> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{
      id: string;
      channel: string;
      region: string;
      status: string;
      sandbox: boolean;
      last_sync_at: DbTimestamp | null;
    }>(sql`
      select id, channel, region, status, sandbox, last_sync_at
      from public.channel_connections order by channel, region
    `);
    return rows.map((c) => ({
      id: c.id,
      channel: c.channel,
      region: c.region,
      status: c.status,
      sandbox: c.sandbox,
      lastSyncAt: iso(c.last_sync_at),
    }));
  });
}

export type Location = {
  id: string;
  code: string;
  name: string;
  isRetailStore: boolean;
  city: string | null;
};

export type TaxProfileSummary = {
  name: string;
  countryCode: string;
  regime: string;
  taxId: string | null;
  pricesIncludeTax: boolean;
};

export type WorkspaceSettings = {
  tenant: TenantProfile;
  taxProfile: TaxProfileSummary | null;
  locations: Location[];
  /** India, tenant_admin / operations_manager only; null for everyone else. */
  fyPrefixReminder: FyPrefixReminder | null;
};

export async function getWorkspaceSettings(): Promise<WorkspaceSettings> {
  return withTenant(async (tx) => {
    const tenants = await tx.execute<TenantRow & FySeriesRow>(sql`select ${TENANT_COLUMNS}, ${FY_SERIES_COLUMN} from public.tenants`);
    const tenant = tenants[0];
    if (!tenant) throw new Error("Tenant row not visible in verified context");
    const tax = await tx.execute<{
      name: string;
      country_code: string;
      tax_regime: string;
      config: Record<string, unknown>;
    }>(sql`
      select name, country_code, tax_regime, config from public.tax_profiles
      where is_default order by created_at limit 1
    `);
    const locations = await tx.execute<{
      id: string;
      code: string;
      name: string;
      is_retail_store: boolean;
      city: string | null;
    }>(sql`
      select id, code, name, is_retail_store, address->>'city' as city
      from public.warehouses order by created_at, code
    `);
    const t = tax[0];
    return {
      tenant: mapTenant(tenant),
      fyPrefixReminder: fyReminder(tenant),
      taxProfile: t
        ? {
            name: t.name,
            countryCode: t.country_code.trim(),
            regime: t.tax_regime,
            taxId: typeof t.config.tax_id === "string" ? t.config.tax_id : null,
            pricesIncludeTax: t.config.prices_include_tax === true,
          }
        : null,
      locations: locations.map((l) => ({
        id: l.id,
        code: l.code,
        name: l.name,
        isRetailStore: l.is_retail_store,
        city: l.city,
      })),
    };
  });
}

export type TeamMember = {
  membershipId: string;
  userId: string;
  email: string;
  fullName: string | null;
  role: MembershipRole;
  joinedAt: string;
};

export type PendingInvitation = {
  id: string;
  email: string;
  role: MembershipRole;
  expiresAt: string;
};

export async function getTeam(): Promise<{ members: TeamMember[]; invitations: PendingInvitation[] }> {
  return withTenant(async (tx) => {
    const members = await tx.execute<{
      id: string;
      user_id: string;
      email: string;
      full_name: string | null;
      role: MembershipRole;
      created_at: DbTimestamp;
    }>(sql`
      select tm.id, tm.user_id, u.email, u.full_name, tm.role::text as role, tm.created_at
      from public.tenant_memberships tm
      join public.users u on u.id = tm.user_id and u.deleted_at is null
      order by tm.role = 'tenant_admin' desc, u.email
    `);
    // RLS returns invitations to tenant_admin sessions only; other roles get an empty list.
    const invitations = await tx.execute<{
      id: string;
      email: string;
      role: MembershipRole;
      expires_at: DbTimestamp;
    }>(sql`
      select id, email, role::text as role, expires_at from public.tenant_invitations
      where accepted_at is null and revoked_at is null and expires_at > now()
      order by created_at desc
    `);
    return {
      members: members.map((m) => ({
        membershipId: m.id,
        userId: m.user_id,
        email: m.email,
        fullName: m.full_name,
        role: m.role,
        joinedAt: iso(m.created_at) ?? "",
      })),
      invitations: invitations.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        expiresAt: iso(i.expires_at) ?? "",
      })),
    };
  });
}

export type PlanSummary = {
  code: string;
  name: string;
  isInternal: boolean;
  /** Self-service tier order (plans.tier_rank); lower = smaller plan. */
  tierRank: number;
  /** Server truth for the plan picker (app.rpc_change_plan enforces the same rules). */
  canSwitch: boolean;
  switchBlockedReason: PlanSwitchBlockedReason | null;
  limits: {
    skus: number | null;
    monthlyOrders: number | null;
    warehouses: number | null;
    channels: number | null;
    seats: number | null;
    posRegisters: number | null;
  };
  priceMinor: number | null;
};

export type UsageMetric = {
  key: "skus" | "monthlyOrders" | "warehouses" | "channels" | "seats";
  used: number;
  limit: number | null;
};

export type BillingOverview = {
  currency: string | null;
  sandboxMode: boolean;
  countryCode: string;
  subscription: {
    planCode: string;
    planName: string;
    isInternal: boolean;
    status: string;
    provider: string | null;
    periodEnd: string | null;
    trialEndsAt: string | null;
  } | null;
  usage: UsageMetric[];
  plans: PlanSummary[];
};

type PlanRow = {
  code: string;
  name: string;
  is_internal: boolean;
  tier_rank: number;
  max_skus: number | null;
  max_monthly_orders: number | null;
  max_warehouses: number | null;
  max_channels: number | null;
  max_staff_seats: number | null;
  max_pos_registers: number | null;
  prices_minor: Record<string, unknown>;
};

function mapPlan(row: PlanRow, currency: string | null, current: CurrentPlan, sandboxMode: boolean): PlanSummary {
  const raw = currency ? row.prices_minor[currency] : undefined;
  const blocked = planSwitchBlockedReason({ code: row.code, tierRank: row.tier_rank }, current, sandboxMode);
  return {
    code: row.code,
    name: row.name,
    isInternal: row.is_internal,
    tierRank: row.tier_rank,
    canSwitch: blocked === null,
    switchBlockedReason: blocked,
    limits: {
      skus: row.max_skus,
      monthlyOrders: row.max_monthly_orders,
      warehouses: row.max_warehouses,
      channels: row.max_channels,
      seats: row.max_staff_seats,
      posRegisters: row.max_pos_registers,
    },
    priceMinor: typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null,
  };
}

export async function getBillingOverview(): Promise<BillingOverview> {
  return withTenant(async (tx) => {
    const tenantRows = await tx.execute<{ base_currency: string | null; country_code: string; sandbox_mode: boolean }>(
      sql`select base_currency, country_code, sandbox_mode from public.tenants`
    );
    const tenant = tenantRows[0];
    if (!tenant) throw new Error("Tenant row not visible in verified context");
    const currency = tenant.base_currency;

    const subs = await tx.execute<PlanRow & {
      status: string;
      billing_provider: string | null;
      current_period_end: DbTimestamp | null;
      trial_ends_at: DbTimestamp | null;
    }>(sql`
      select p.code, p.name, p.is_internal, p.tier_rank, p.prices_minor, p.max_pos_registers,
             -- Platform quota overrides win over the plan (same function as the quota trigger).
             app.effective_limit(s.tenant_id, 'skus', p.max_skus)::float8 as max_skus,
             app.effective_limit(s.tenant_id, 'monthly_orders', p.max_monthly_orders)::float8 as max_monthly_orders,
             app.effective_limit(s.tenant_id, 'warehouses', p.max_warehouses)::float8 as max_warehouses,
             app.effective_limit(s.tenant_id, 'channels', p.max_channels)::float8 as max_channels,
             app.effective_limit(s.tenant_id, 'seats', p.max_staff_seats)::float8 as max_staff_seats,
             s.status, s.billing_provider, s.current_period_end, s.trial_ends_at
      from public.subscriptions s
      join public.plans p on p.id = s.plan_id
      where s.status in ('trialing', 'active', 'past_due')
      order by s.created_at desc
      limit 1
    `);
    const sub = subs[0] ?? null;

    const counts = await tx.execute<{
      skus: number;
      monthly_orders: number;
      warehouses: number;
      channels: number;
      seats: number;
    }>(sql`
      select
        (select count(*)::int from public.products where deleted_at is null) as skus,
        (select count(*)::int from public.orders
          where deleted_at is null and created_at >= date_trunc('month', now())) as monthly_orders,
        (select count(*)::int from public.warehouses) as warehouses,
        (select count(*)::int from public.channel_connections) as channels,
        (select count(*)::int from public.tenant_memberships)
          + (select count(*)::int from public.tenant_invitations
             where accepted_at is null and revoked_at is null and expires_at > now()) as seats
    `);
    const c = counts[0] ?? { skus: 0, monthly_orders: 0, warehouses: 0, channels: 0, seats: 0 };

    const plans = await tx.execute<PlanRow>(sql`
      select code, name, is_internal, tier_rank, max_skus, max_monthly_orders, max_warehouses, max_channels,
             max_staff_seats, max_pos_registers, prices_minor
      from public.plans
      where not is_internal
      order by tier_rank, display_order, code
    `);

    return {
      currency,
      sandboxMode: tenant.sandbox_mode,
      countryCode: tenant.country_code,
      subscription: sub
        ? {
            planCode: sub.code,
            planName: sub.name,
            isInternal: sub.is_internal,
            status: sub.status,
            provider: sub.billing_provider,
            periodEnd: iso(sub.current_period_end),
            trialEndsAt: iso(sub.trial_ends_at),
          }
        : null,
      usage: [
        { key: "skus", used: c.skus, limit: sub?.max_skus ?? null },
        { key: "monthlyOrders", used: c.monthly_orders, limit: sub?.max_monthly_orders ?? null },
        { key: "warehouses", used: c.warehouses, limit: sub?.max_warehouses ?? null },
        { key: "channels", used: c.channels, limit: sub?.max_channels ?? null },
        { key: "seats", used: c.seats, limit: sub?.max_staff_seats ?? null },
      ],
      plans: plans.map((p) =>
        mapPlan(
          p,
          currency,
          sub ? { code: sub.code, status: sub.status, isInternal: sub.is_internal, tierRank: sub.tier_rank } : null,
          tenant.sandbox_mode
        )
      ),
    };
  });
}

/** Read the plan price on the server (never trust a client-sent amount). */
export async function getPlanPrice(
  planCode: string
): Promise<{ priceMinor: number | null; currency: string | null; countryCode: string; isDowngrade: boolean } | null> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{
      prices_minor: Record<string, unknown>;
      base_currency: string | null;
      country_code: string;
      is_internal: boolean;
      tier_rank: number;
      current_tier_rank: number | null;
    }>(sql`
      select p.prices_minor, t.base_currency, t.country_code, p.is_internal, p.tier_rank,
             (select cp.tier_rank from public.subscriptions s join public.plans cp on cp.id = s.plan_id
              where s.status in ('trialing', 'active', 'past_due')
              order by s.created_at desc limit 1) as current_tier_rank
      from public.plans p cross join public.tenants t
      where p.code = ${planCode}
    `);
    const row = rows[0];
    if (!row || row.is_internal) return null;
    const raw = row.base_currency ? row.prices_minor[row.base_currency] : undefined;
    return {
      priceMinor: typeof raw === "number" && Number.isInteger(raw) ? raw : null,
      currency: row.base_currency,
      countryCode: row.country_code,
      // Early exit before the BillingAdapter call; app.rpc_change_plan enforces it again (OM019).
      isDowngrade: row.current_tier_rank !== null && row.tier_rank < row.current_tier_rank,
    };
  });
}

// ---------------------------------------------------------------------------
// Business & tax profile (Phase 6.5)
// ---------------------------------------------------------------------------
export class SettingsForbiddenError extends Error {
  constructor() {
    super("Missing permission: settings.view");
    this.name = "SettingsForbiddenError";
  }
}

export type RegisteredAddress = {
  line1: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
};

export type BusinessTaxProfileDTO = {
  id: string;
  name: string;
  countryCode: string;
  regime: string;
  /** Which registration the form asks for (GSTIN, VAT, TRN, EIN, BN, generic tax id). */
  taxIdKind: TaxIdKind;
  taxId: string | null;
  homeRegion: string | null;
  eori: string | null;
  usesHomeRegion: boolean;
  usesEori: boolean;
  /** Pass back as expectedTaxProfileUpdatedAt. */
  updatedAt: string;
};

export type BusinessProfileDTO = {
  /** Pass back as expectedUpdatedAt. */
  updatedAt: string;
  name: string;
  legalName: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  /** Read-only: drives tax regime, billing provider and marketplace regions. */
  countryCode: string;
  address: RegisteredAddress;
  timezone: string | null;
  weightUnit: string | null;
  dimensionUnit: string | null;
  invoiceFooter: string | null;
  upiId: string | null;
  upiPayeeName: string | null;
  baseCurrency: string | null;
  /** True once any order / invoice / quotation / credit note exists. */
  baseCurrencyLocked: boolean;
  /** Default tax profile (seller registration printed on new documents). */
  taxProfile: BusinessTaxProfileDTO | null;
  /** Server truth for the form: only tenant_admin may save. */
  canEdit: boolean;
};

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Business profile for Settings (tenant_admin / operations_manager read; tenant_admin edits). */
export async function getBusinessProfile(): Promise<BusinessProfileDTO> {
  return withTenant(async (tx) => {
    // Role re-derived by Postgres from tenant_memberships for this verified session.
    const roleRows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
    const role = roleRows[0]?.role ?? null;
    if (!isMembershipRole(role) || !can(role, "settings.view")) throw new SettingsForbiddenError();

    const rows = await tx.execute<{
      updated_at: DbTimestamp;
      name: string;
      legal_name: string | null;
      support_email: string | null;
      support_phone: string | null;
      country_code: string;
      registered_address: Record<string, unknown> | null;
      timezone: string | null;
      weight_unit: string | null;
      dimension_unit: string | null;
      invoice_footer: string | null;
      upi_id: string | null;
      upi_payee_name: string | null;
      base_currency: string | null;
      currency_locked: boolean;
    }>(sql`
      select t.updated_at, t.name, t.legal_name, t.support_email, t.support_phone, t.country_code,
             t.registered_address, t.timezone, t.weight_unit, t.dimension_unit, t.invoice_footer,
             t.upi_id, t.upi_payee_name, t.base_currency,
             (exists (select 1 from public.orders)
              or exists (select 1 from public.invoices)
              or exists (select 1 from public.quotations)
              or exists (select 1 from public.credit_notes)) as currency_locked
      from public.tenants t
    `);
    const t = rows[0];
    if (!t) throw new Error("Tenant row not visible in verified context");
    const tax = await tx.execute<{
      id: string;
      name: string;
      country_code: string;
      tax_regime: string;
      config: Record<string, unknown>;
      updated_at: DbTimestamp;
    }>(sql`
      select id, name, country_code, tax_regime, config, updated_at from public.tax_profiles
      where is_default order by created_at limit 1
    `);
    const tp = tax[0];
    const a = t.registered_address ?? {};
    return {
      updatedAt: toIso(t.updated_at),
      name: t.name,
      legalName: t.legal_name,
      supportEmail: t.support_email,
      supportPhone: t.support_phone,
      countryCode: t.country_code.trim(),
      address: {
        line1: stringOrNull(a.line1),
        line2: stringOrNull(a.line2),
        city: stringOrNull(a.city),
        region: stringOrNull(a.region),
        postalCode: stringOrNull(a.postalCode),
      },
      timezone: t.timezone,
      weightUnit: t.weight_unit,
      dimensionUnit: t.dimension_unit,
      invoiceFooter: t.invoice_footer,
      upiId: t.upi_id,
      upiPayeeName: t.upi_payee_name,
      baseCurrency: t.base_currency,
      baseCurrencyLocked: t.currency_locked,
      taxProfile: tp
        ? {
            id: tp.id,
            name: tp.name,
            countryCode: tp.country_code.trim(),
            regime: tp.tax_regime,
            taxIdKind: taxIdKindFor(tp.tax_regime),
            taxId: stringOrNull(tp.config.tax_id),
            homeRegion: stringOrNull(tp.config.home_region),
            eori: stringOrNull(tp.config.eori),
            usesHomeRegion: regimeUsesHomeRegion(tp.tax_regime),
            usesEori: regimeUsesEori(tp.tax_regime),
            updatedAt: toIso(tp.updated_at),
          }
        : null,
      canEdit: can(role, "settings.manage"),
    };
  });
}

export type MyProfileDTO = { userId: string; email: string; fullName: string | null; updatedAt: string };

/** The signed-in user's own profile row (any role). */
export async function getMyProfile(): Promise<MyProfileDTO> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{ id: string; email: string; full_name: string | null; updated_at: DbTimestamp }>(sql`
      select id, email, full_name, updated_at from public.users where id = app.current_app_user_id()
    `);
    const u = rows[0];
    if (!u) throw new Error("User row not visible in verified context");
    return { userId: u.id, email: u.email, fullName: u.full_name, updatedAt: toIso(u.updated_at) };
  });
}
