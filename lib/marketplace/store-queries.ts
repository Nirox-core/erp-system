import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { connectorFor } from "@/adapters/marketplace/registry";
import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";

import { parseListingStatus } from "./display";
import { withMarketplaceRead } from "./queries";
import { computePushQuantity, type StockSnapshot } from "./stock-math";
import { ATTENTION_STATUSES, stockStatus } from "./stock-status";
import type { ManualStoreDTO, ProductStoreDTO, ProductStoresDTO, PublishStockDTO, StoreOption } from "./store-dto";
import { parseStoreRef } from "./store-ref";

const snapshot = (units: string | null): StockSnapshot => (units === null ? { kind: "untracked" } : { kind: "simple", available: units });
/** Whole sellable units, before any buffer or cap. */
const wholeUnits = (units: string | null): number | null => (units === null ? null : computePushQuantity(snapshot(units), 0, null));

// ---------------------------------------------------------------------------
// Catalog filters and export (for `products p`)
// ---------------------------------------------------------------------------
/** Ticked by hand, or live through sync. Drafts, rejected or failed listings and archived stores do not count. `store` null = anywhere. */
export function listedOnSql(store: string | null): SQL {
  const ref = store ? parseStoreRef(store) : null;
  const hand = sql`exists (
    select 1 from public.store_listings sl
    left join public.manual_stores ms on ms.tenant_id = sl.tenant_id and ms.id = sl.manual_store_id
    where sl.tenant_id = p.tenant_id and sl.product_id = p.id and sl.is_listed and ms.deleted_at is null
      ${ref ? (ref.kind === "manual" ? sql`and sl.manual_store_id = ${ref.id}::uuid` : sql`and sl.channel_connection_id = ${ref.id}::uuid`) : sql``})`;
  if (ref?.kind === "manual") return hand;
  return sql`(${hand} or exists (
    select 1 from public.channel_listings cl
    where cl.tenant_id = p.tenant_id and cl.product_id = p.id and cl.status = 'live'
      ${ref ? sql`and cl.channel_connection_id = ${ref.id}::uuid` : sql``}))`;
}

const ATTENTION = sql.join(ATTENTION_STATUSES.map((s) => sql`${s}`), sql`, `);

export function stockAttentionSql(store: string | null): SQL {
  const ref = store ? parseStoreRef(store) : null;
  return sql`p.id in (
    select st.product_id from app.store_stock(null) st where st.status in (${ATTENTION})
      ${ref ? (ref.kind === "manual" ? sql`and st.manual_store_id = ${ref.id}::uuid` : sql`and st.channel_connection_id = ${ref.id}::uuid`) : sql``})`;
}

/** Per product: the stores it is listed on, what they show, and whether one needs attention. For the catalog CSV. */
export const LISTING_SUMMARY_SQL = sql`
  select st.product_id, string_agg(st.store_name, '; ' order by st.store_name) as listed_on,
         string_agg(st.store_name || ': ' || st.shown_qty, '; ' order by st.store_name) as website_quantities,
         bool_or(st.status in (${ATTENTION})) as stock_attention
  from app.store_stock(null) st group by st.product_id`;

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------
/** Archived stores are included: past orders and order filters still use them. */
export async function listManualStores(): Promise<ManualStoreDTO[]> {
  return withMarketplaceRead("channels.view", async (tx) => {
    const rows = await tx.execute<{ id: string; name: string; url: string | null; archived: boolean; listed: number; updated_at: DbTimestamp }>(sql`
      select s.id, s.name, s.url, s.deleted_at is not null as archived, s.updated_at,
             (select count(*)::int from public.store_listings l
              join public.products p on p.tenant_id = l.tenant_id and p.id = l.product_id and p.deleted_at is null
              where l.tenant_id = s.tenant_id and l.manual_store_id = s.id and l.is_listed) as listed
      from public.manual_stores s
      order by s.deleted_at is not null, lower(s.name), s.id`);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      url: r.url,
      archived: r.archived,
      listedCount: r.listed,
      updatedAt: toIso(r.updated_at),
    }));
  });
}

type ConnectionBits = { id: string; channel: string; region: string; sandbox: boolean; display_name: string | null };
const channelOption = (c: ConnectionBits): StoreOption => ({
  ref: `channel:${c.id}`,
  kind: "channel",
  name: c.display_name,
  channel: c.channel,
  region: c.region,
  connectorId: connectorFor(c.channel, c.region),
  sandbox: c.sandbox,
});

/** Active manual stores and connected channels, for the catalog filter and bulk tick. */
export async function listStoreOptions(): Promise<StoreOption[]> {
  return withMarketplaceRead("channels.view", async (tx) => {
    const manual = await tx.execute<{ id: string; name: string }>(sql`
      select id, name from public.manual_stores where deleted_at is null order by lower(name), id`);
    const channels = await tx.execute<ConnectionBits>(sql`
      select id, channel, region, sandbox, display_name from public.channel_connections
      where channel <> 'pos' order by channel, region, sandbox`);
    return [...manual.map((m): StoreOption => ({ ref: `manual:${m.id}`, kind: "manual", name: m.name })), ...channels.map(channelOption)];
  });
}

// ---------------------------------------------------------------------------
// One product on every store
// ---------------------------------------------------------------------------
export async function listProductStores(productId: string): Promise<ProductStoresDTO> {
  return withMarketplaceRead("channels.view", async (tx) => {
    const product = await tx.execute<{ units: string | null; low: boolean; family: number }>(sql`
      select app.sellable_units(p.tenant_id, p.id)::text as units,
             exists (select 1 from public.stock_alerts a
                     where a.tenant_id = p.tenant_id and a.product_id = p.id and a.status = 'open') as low,
             (select count(*)::int from public.products f
              where f.tenant_id = p.tenant_id and f.deleted_at is null
                and coalesce(f.variant_of, f.id) = coalesce(p.variant_of, p.id)) as family
      from public.products p where p.id = ${productId}::uuid and p.deleted_at is null`);
    const p = product[0];
    if (!p) return { stores: [], familySize: 0 };

    type Hand = { is_listed: boolean | null; item_url: string | null; website_qty: number | null; last_checked_at: DbTimestamp | null; row_updated_at: DbTimestamp | null };
    const hand = (r: Hand) => ({
      listed: r.is_listed === true,
      itemUrl: r.item_url,
      websiteQty: r.website_qty,
      lastCheckedAt: r.last_checked_at === null ? null : toIso(r.last_checked_at),
      updatedAt: r.row_updated_at === null ? null : toIso(r.row_updated_at),
    });

    const manual = await tx.execute<Hand & { id: string; name: string; url: string | null }>(sql`
      select s.id, s.name, s.url, l.is_listed, l.item_url, l.website_qty, l.last_checked_at, l.updated_at as row_updated_at
      from public.manual_stores s
      left join public.store_listings l
        on l.tenant_id = s.tenant_id and l.manual_store_id = s.id and l.product_id = ${productId}::uuid
      where s.deleted_at is null
      order by lower(s.name), s.id`);
    const channels = await tx.execute<
      Hand &
        ConnectionBits & {
          units: string | null;
          listing_id: string | null;
          listing_status: string | null;
          last_error_code: string | null;
          last_error_message: string | null;
          external_sku: string | null;
          last_pushed_qty: number | null;
          last_inventory_push_at: DbTimestamp | null;
          buffer_stock: number;
          max_listing_qty: number | null;
        }
    >(sql`
      select c.id, c.channel, c.region, c.sandbox, c.display_name,
             l.is_listed, l.item_url, l.website_qty, l.last_checked_at, l.updated_at as row_updated_at,
             app.sellable_units(c.tenant_id, ${productId}::uuid, c.stock_warehouse_ids)::text as units,
             cl.id as listing_id, cl.status as listing_status, cl.last_error_code, cl.last_error_message, m.external_sku, cl.last_pushed_qty, cl.last_inventory_push_at,
             coalesce(m.buffer_stock, c.buffer_stock) as buffer_stock, coalesce(m.max_listing_qty, c.max_listing_qty) as max_listing_qty
      from public.channel_connections c
      left join public.store_listings l
        on l.tenant_id = c.tenant_id and l.channel_connection_id = c.id and l.product_id = ${productId}::uuid
      left join public.channel_listings cl
        on cl.tenant_id = c.tenant_id and cl.channel_connection_id = c.id and cl.product_id = ${productId}::uuid
      left join public.sku_mappings m on m.tenant_id = cl.tenant_id and m.id = cl.sku_mapping_id
      where c.channel <> 'pos'
      order by c.channel, c.region, c.sandbox`);

    const units = wholeUnits(p.units);
    const stores: ProductStoreDTO[] = manual.map((r) => {
      const h = hand(r);
      return {
        store: { ref: `manual:${r.id}`, kind: "manual", name: r.name },
        storeUrl: r.url,
        ...h,
        sync: null,
        available: units,
        status: h.listed ? stockStatus({ available: units, shown: h.websiteQty, expected: null, live: false, lowStock: p.low }) : null,
      };
    });
    for (const r of channels) {
      const h = hand(r);
      const live = r.listing_status === "live";
      const toSendQty = computePushQuantity(snapshot(r.units), r.buffer_stock, r.max_listing_qty);
      const available = wholeUnits(r.units);
      stores.push({
        store: channelOption(r),
        storeUrl: null,
        ...h,
        sync:
          r.listing_id && r.listing_status && r.external_sku
            ? {
                listingId: r.listing_id,
                status: parseListingStatus(r.listing_status),
                errorCode: r.last_error_code,
                errorMessage: r.last_error_message,
                externalSku: r.external_sku,
                lastSentQty: r.last_pushed_qty,
                lastSentAt: r.last_inventory_push_at === null ? null : toIso(r.last_inventory_push_at),
                toSendQty,
              }
            : null,
        available,
        status:
          live || h.listed
            ? stockStatus({
                available,
                shown: live ? r.last_pushed_qty : h.websiteQty,
                expected: live ? toSendQty : null,
                live,
                lowStock: p.low,
              })
            : null,
      });
    }
    return { stores, familySize: p.family };
  });
}

/** What the publish wizard needs to show the quantity each channel would get. Runs in the caller's transaction. */
export async function loadPublishStock(tx: DbTx, productId: string): Promise<PublishStockDTO | null> {
  const product = await tx.execute<{ is_bundle: boolean }>(sql`
    select is_bundle from public.products where id = ${productId}::uuid and deleted_at is null`);
  if (!product[0]) return null;
  const rows = await tx.execute<{
    id: string;
    units: string | null;
    buffer_stock: number;
    max_listing_qty: number | null;
    sync_enabled: boolean;
    last_pushed_qty: number | null;
  }>(sql`
    select c.id, app.sellable_units(c.tenant_id, ${productId}::uuid, c.stock_warehouse_ids)::text as units,
           coalesce(m.buffer_stock, c.buffer_stock) as buffer_stock, coalesce(m.max_listing_qty, c.max_listing_qty) as max_listing_qty,
           c.inventory_sync_enabled and coalesce(m.inventory_sync_enabled, true) as sync_enabled, cl.last_pushed_qty
    from public.channel_connections c
    left join public.sku_mappings m on m.tenant_id = c.tenant_id and m.channel_connection_id = c.id and m.product_id = ${productId}::uuid
    left join public.channel_listings cl on cl.tenant_id = m.tenant_id and cl.sku_mapping_id = m.id
    where c.channel <> 'pos'`);
  return {
    isBundle: product[0].is_bundle,
    connections: Object.fromEntries(
      rows.map((r) => [
        r.id,
        { units: r.units, bufferStock: r.buffer_stock, maxListingQty: r.max_listing_qty, syncEnabled: r.sync_enabled, lastSentQty: r.last_pushed_qty },
      ])
    ),
  };
}

export type OversoldStore = { store: string; sku: string; websiteQty: number; available: string };

/**
 * Hand-listed stores that show more units than are left of the orders' SKUs, of their combo components, or of combos that
 * share those components. Nobody but the user can lower those numbers.
 */
export async function loadOversoldStores(tx: DbTx, orders: string | readonly string[]): Promise<OversoldStore[]> {
  const rows = await tx.execute<{ store_name: string; sku: string; shown_qty: number; available: string }>(sql`
    with sold as (
      select distinct product_id from public.order_items where order_id in (select x::uuid from jsonb_array_elements_text(${JSON.stringify([orders].flat())}::jsonb) x) and product_id is not null
    ), leaf as (
      select product_id from sold
      union select b.component_product_id from public.product_bundle_items b join sold on sold.product_id = b.bundle_product_id
    ), affected as (
      select product_id from leaf
      union select b.bundle_product_id from public.product_bundle_items b join leaf on leaf.product_id = b.component_product_id
    )
    select s.store_name, p.sku, s.shown_qty, s.available::text as available
    from app.store_stock((select coalesce(array_agg(product_id), '{}') from affected)) s
    join public.products p on p.id = s.product_id
    where s.hand_listed and not s.live and s.status in ('out_of_stock', 'too_many')
    order by s.store_name, p.sku
    limit 20`);
  return rows.map((r) => ({ store: r.store_name, sku: r.sku, websiteQty: r.shown_qty, available: r.available }));
}
