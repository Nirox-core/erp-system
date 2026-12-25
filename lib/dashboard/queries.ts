import "server-only";

import { sql } from "drizzle-orm";

import { withTenant } from "@/lib/db";
import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { needsTaxSetup } from "@/lib/tax/rates";

/** Money is aggregated in SQL (NUMERIC) and returned as decimal strings, never JS floats. */
export type DashboardKpis = {
  currency: string | null;
  revenue: string;
  revenuePrev: string;
  revenueDeltaPct: string | null;
  orders: number;
  ordersPrev: number;
  ordersDeltaPct: string | null;
  aov: string;
  rtoRatePct: string;
  otherCurrencyOrders: number;
};

export type DailyPoint = { day: string; revenue: string; orders: number };
export type ChannelPoint = { channel: string; revenue: string; orders: number };
export type LowStockItem = { sku: string; name: string; onHand: string; reorderPoint: number };
export type RecentOrder = {
  id: string;
  externalOrderId: string | null;
  channel: string;
  status: string;
  grandTotal: string;
  currency: string;
  createdAt: string;
};
export type StatusCount = { status: string; orders: number };

export type DashboardData = {
  timezone: string;
  /** The default tax profile has no rate yet, so taxed sales cannot be priced. */
  taxSetupNeeded: boolean;
  kpis: DashboardKpis;
  daily: DailyPoint[];
  channels: ChannelPoint[];
  lowStock: LowStockItem[];
  recentOrders: RecentOrder[];
  statusCounts: StatusCount[];
  activeChannels: number;
};

const EXCLUDED_REVENUE_STATUSES = sql`('cancelled', 'return_rto')`;

async function tenantLocale(tx: DbTx): Promise<{ timezone: string; currency: string | null; taxSetupNeeded: boolean }> {
  const rows = await tx.execute<{
    timezone: string | null;
    base_currency: string | null;
    tax_regime: string | null;
    tax_config: Record<string, unknown> | null;
  }>(sql`
    select t.timezone, t.base_currency, tp.tax_regime, tp.config as tax_config
    from public.tenants t
    left join lateral (
      select p.tax_regime, p.config from public.tax_profiles p
      where p.tenant_id = t.id and p.is_default order by p.created_at limit 1
    ) tp on true
  `);
  const row = rows[0];
  return {
    timezone: row?.timezone ?? "UTC",
    currency: row?.base_currency ?? null,
    taxSetupNeeded: !!row?.tax_regime && needsTaxSetup(row.tax_regime, row.tax_config),
  };
}

async function loadDaily(tx: DbTx, timezone: string, currency: string | null): Promise<DailyPoint[]> {
  const rows = await tx.execute<{ day: string; revenue: string; orders: number }>(sql`
    with days as (
      select generate_series(
        (now() at time zone ${timezone})::date - 29,
        (now() at time zone ${timezone})::date,
        interval '1 day'
      )::date as day
    )
    select
      to_char(d.day, 'YYYY-MM-DD') as day,
      coalesce(sum(o.grand_total) filter (where o.status not in ${EXCLUDED_REVENUE_STATUSES}), 0)::text as revenue,
      count(o.id)::int as orders
    from days d
    left join public.orders o
      on (o.created_at at time zone ${timezone})::date = d.day
     and o.deleted_at is null
     and o.currency = ${currency}
    group by d.day
    order by d.day
  `);
  return rows.map((r) => ({ day: r.day, revenue: r.revenue, orders: r.orders }));
}

async function loadChannels(tx: DbTx, currency: string | null): Promise<ChannelPoint[]> {
  const rows = await tx.execute<{ channel: string; revenue: string; orders: number }>(sql`
    select channel,
           coalesce(sum(grand_total) filter (where status not in ${EXCLUDED_REVENUE_STATUSES}), 0)::text as revenue,
           count(*)::int as orders
    from public.orders
    where deleted_at is null and currency = ${currency} and created_at >= now() - interval '30 days'
    group by channel
    order by sum(grand_total) filter (where status not in ${EXCLUDED_REVENUE_STATUSES}) desc nulls last
  `);
  return rows.map((r) => ({ channel: r.channel, revenue: r.revenue, orders: r.orders }));
}

export async function getDashboardData(includeFinancials: boolean): Promise<DashboardData> {
  return withTenant(async (tx) => {
    const { timezone, currency, taxSetupNeeded } = await tenantLocale(tx);

    const kpiRows = await tx.execute<{
      revenue: string;
      revenue_prev: string;
      revenue_delta_pct: string | null;
      orders: number;
      orders_prev: number;
      orders_delta_pct: string | null;
      aov: string;
      rto_rate_pct: string;
      other_currency_orders: number;
    }>(sql`
      with scoped as (
        select o.*,
               o.created_at >= now() - interval '30 days' as is_cur,
               o.created_at < now() - interval '30 days' as is_prev
        from public.orders o
        where o.deleted_at is null and o.created_at >= now() - interval '60 days'
      ),
      agg as (
        select
          coalesce(sum(grand_total) filter (where is_cur and currency = ${currency}
            and status not in ${EXCLUDED_REVENUE_STATUSES}), 0) as revenue,
          coalesce(sum(grand_total) filter (where is_prev and currency = ${currency}
            and status not in ${EXCLUDED_REVENUE_STATUSES}), 0) as revenue_prev,
          count(*) filter (where is_cur) as orders,
          count(*) filter (where is_prev) as orders_prev,
          count(*) filter (where is_cur and currency = ${currency}
            and status not in ${EXCLUDED_REVENUE_STATUSES}) as paid_orders,
          count(*) filter (where is_cur and status = 'return_rto') as rto,
          count(*) filter (where is_cur and channel not in ('offline_pos', 'b2b_wholesale')) as shippable,
          count(*) filter (where is_cur and currency is distinct from ${currency}) as other_currency
        from scoped
      )
      select
        revenue::text,
        revenue_prev::text,
        case when revenue_prev > 0 then round((revenue - revenue_prev) / revenue_prev * 100, 1)::text end
          as revenue_delta_pct,
        orders::int,
        orders_prev::int,
        case when orders_prev > 0 then round((orders - orders_prev)::numeric / orders_prev * 100, 1)::text end
          as orders_delta_pct,
        coalesce(round(revenue / nullif(paid_orders, 0), 4), 0)::text as aov,
        coalesce(round(rto::numeric / nullif(shippable, 0) * 100, 1), 0)::text as rto_rate_pct,
        other_currency::int as other_currency_orders
      from agg
    `);
    const k = kpiRows[0];
    if (!k) throw new Error("KPI query returned no row");

    const lowStock = await tx.execute<{
      sku: string;
      name: string;
      on_hand: string;
      reorder_point: number;
    }>(sql`
      -- Same source as the inventory alerts screen: open stock_alerts (per warehouse threshold,
      -- maintained by the ledger trigger) + the live snapshot. Never a stock_ledger SUM.
      select p.sku, p.name,
             coalesce(b.available, 0)::text as on_hand,
             ceil(a.threshold)::int as reorder_point
      from public.stock_alerts a
      join public.products p on p.id = a.product_id and p.tenant_id = a.tenant_id and p.deleted_at is null
      left join public.stock_balances b
        on b.tenant_id = a.tenant_id and b.warehouse_id = a.warehouse_id and b.product_id = a.product_id
      where a.status = 'open'
      order by (a.alert_type = 'out_of_stock') desc,
               coalesce(b.available, 0) / greatest(a.threshold, 1), a.opened_at
      limit 6
    `);

    const statusCounts = await tx.execute<{ status: string; orders: number }>(sql`
      select status, count(*)::int as orders from public.orders
      where deleted_at is null and created_at >= now() - interval '30 days'
      group by status order by count(*) desc
    `);

    const active = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from public.channel_connections where status in ('connected', 'sandbox')
    `);

    let daily: DailyPoint[] = [];
    let channels: ChannelPoint[] = [];
    let recentOrders: RecentOrder[] = [];
    if (includeFinancials) {
      daily = await loadDaily(tx, timezone, currency);
      channels = await loadChannels(tx, currency);
      const recent = await tx.execute<{
        id: string;
        external_order_id: string | null;
        channel: string;
        status: string;
        grand_total: string;
        currency: string;
        created_at: DbTimestamp;
      }>(sql`
        select id, external_order_id, channel, status, grand_total::text, currency, created_at
        from public.orders where deleted_at is null
        order by created_at desc limit 8
      `);
      recentOrders = recent.map((r) => ({
        id: r.id,
        externalOrderId: r.external_order_id,
        channel: r.channel,
        status: r.status,
        grandTotal: r.grand_total,
        currency: r.currency,
        createdAt: toIso(r.created_at),
      }));
    }

    const kpis: DashboardKpis = {
      currency,
      revenue: includeFinancials ? k.revenue : "0",
      revenuePrev: includeFinancials ? k.revenue_prev : "0",
      revenueDeltaPct: includeFinancials ? k.revenue_delta_pct : null,
      orders: k.orders,
      ordersPrev: k.orders_prev,
      ordersDeltaPct: k.orders_delta_pct,
      aov: includeFinancials ? k.aov : "0",
      rtoRatePct: k.rto_rate_pct,
      otherCurrencyOrders: k.other_currency_orders,
    };

    return {
      timezone,
      taxSetupNeeded,
      kpis,
      daily,
      channels,
      lowStock: lowStock.map((l) => ({
        sku: l.sku,
        name: l.name,
        onHand: l.on_hand,
        reorderPoint: l.reorder_point,
      })),
      recentOrders,
      statusCounts,
      activeChannels: active[0]?.n ?? 0,
    };
  });
}

/** CSV export rows (30-day daily series + channel mix), read in the caller's transaction. */
export async function loadDashboardExport(tx: DbTx): Promise<{
  currency: string | null;
  daily: DailyPoint[];
  channels: ChannelPoint[];
}> {
  const { timezone, currency } = await tenantLocale(tx);
  return {
    currency,
    daily: await loadDaily(tx, timezone, currency),
    channels: await loadChannels(tx, currency),
  };
}
