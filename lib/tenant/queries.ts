import "server-only";

import { sql } from "drizzle-orm";

import { withTenant } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import type { MembershipRole } from "@/types";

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
  title: string;
  body: string | null;
  eventType: string;
  deepLink: string | null;
  createdAt: string;
  read: boolean;
};

export type ShellData = {
  tenant: TenantProfile;
  channels: ChannelStatus[];
  notifications: NotificationItem[];
  unreadCount: number;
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

/** RLS scopes `tenants` to the verified context, so no id filter is accepted or needed. */
export async function getShellData(): Promise<ShellData> {
  return withTenant(async (tx) => {
    const tenants = await tx.execute<TenantRow>(sql`select ${TENANT_COLUMNS} from public.tenants`);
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

    const notifications = await tx.execute<{
      id: string;
      title: string;
      body: string | null;
      event_type: string;
      deep_link: string | null;
      created_at: DbTimestamp;
      read_at: DbTimestamp | null;
    }>(sql`
      select id, title, body, event_type, deep_link, created_at, read_at
      from public.notifications
      order by created_at desc
      limit 20
    `);
    const unread = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from public.notifications where read_at is null
    `);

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
        title: n.title,
        body: n.body,
        eventType: n.event_type,
        deepLink: n.deep_link && n.deep_link.startsWith("/") && !n.deep_link.startsWith("//") ? n.deep_link : null,
        createdAt: iso(n.created_at) ?? "",
        read: n.read_at !== null,
      })),
      unreadCount: unread[0]?.n ?? 0,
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
};

export async function getWorkspaceSettings(): Promise<WorkspaceSettings> {
  return withTenant(async (tx) => {
    const tenants = await tx.execute<TenantRow>(sql`select ${TENANT_COLUMNS} from public.tenants`);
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
  max_skus: number | null;
  max_monthly_orders: number | null;
  max_warehouses: number | null;
  max_channels: number | null;
  max_staff_seats: number | null;
  max_pos_registers: number | null;
  prices_minor: Record<string, unknown>;
};

function mapPlan(row: PlanRow, currency: string | null): PlanSummary {
  const raw = currency ? row.prices_minor[currency] : undefined;
  return {
    code: row.code,
    name: row.name,
    isInternal: row.is_internal,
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
      select p.code, p.name, p.is_internal, p.max_skus, p.max_monthly_orders, p.max_warehouses,
             p.max_channels, p.max_staff_seats, p.max_pos_registers, p.prices_minor,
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
      select code, name, is_internal, max_skus, max_monthly_orders, max_warehouses, max_channels,
             max_staff_seats, max_pos_registers, prices_minor
      from public.plans
      where not is_internal
      order by display_order, code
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
      plans: plans.map((p) => mapPlan(p, currency)),
    };
  });
}

/** Read the plan price on the server (never trust a client-sent amount). */
export async function getPlanPrice(
  planCode: string
): Promise<{ priceMinor: number | null; currency: string | null; countryCode: string } | null> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{ prices_minor: Record<string, unknown>; base_currency: string | null; country_code: string; is_internal: boolean }>(sql`
      select p.prices_minor, t.base_currency, t.country_code, p.is_internal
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
    };
  });
}
