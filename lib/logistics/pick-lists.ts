import "server-only";

import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { formatUnits, parseUnits } from "@/lib/money/decimal";
import { withOrdersRead } from "@/lib/orders/queries";

import type { Paged } from "./dto";
import type { PackingItem } from "./packing-scan";
import { combinePickRows, type PickListStatus, type PickRow } from "./pick-list-core";
import type { AssociatedItem, CombinedPickList, ManualItem, OrderPackingDetail, PackingLookup, PickListItem, PickListOrder, PickListProblem, ReadyOrder } from "./pick-pack-dto";
import { packingLookupSchema, PICK_LIST_MAX_ORDERS, pickListFiltersSchema } from "./pick-pack-schemas";

/**
 * Pick lists and the packing scan: reads. Permission orders.fulfil (admin, operations, warehouse), checked against the role in
 * the database; row policies limit rows to the workspace. What an order needs comes from app.order_pack_requirements, the
 * same function app.rpc_order_pack_verify compares the scans with. No money column is selected.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXCLUDED = ["cancelled", "return_rto"];
const plain = (v: string): string => formatUnits(parseUnits(v));
/** For `order_items i`: typed-in goods, which nobody can scan. A typed-in service (SAC, chapter 99) is not in the parcel. */
const UNCOUNTED_ITEM = sql`i.product_id is null and coalesce(i.hsn_sac, '') not like '99%'`;
const orderNumber = sql`coalesce(o.order_number, o.external_order_id, o.store_order_ref, o.id::text)`;

type HeadRow = {
  id: string; pick_list_number: string; status: PickListStatus; warehouse_id: string; warehouse_code: string; warehouse_name: string; order_count: number;
  created_by: string | null; created_at: DbTimestamp; closed_at: DbTimestamp | null; total: number;
};
const HEAD = sql`l.id, l.pick_list_number, l.status, l.warehouse_id, w.code as warehouse_code, w.name as warehouse_name,
  (select count(*)::int from public.pick_list_orders x where x.tenant_id = l.tenant_id and x.pick_list_id = l.id) as order_count,
  (select u.full_name from public.users u where u.id = l.created_by) as created_by,
  l.created_at, coalesce(l.completed_at, l.cancelled_at) as closed_at`;
const headDto = (r: HeadRow, counts: { items: number; batches: number }): PickListItem => ({
  id: r.id,
  number: r.pick_list_number,
  status: r.status,
  warehouseId: r.warehouse_id,
  warehouseCode: r.warehouse_code,
  orderCount: r.order_count,
  itemCount: counts.items,
  batchCount: counts.batches,
  createdBy: r.created_by,
  createdAt: toIso(r.created_at),
  closedAt: r.closed_at === null ? null : toIso(r.closed_at),
});

export async function listPickLists(input: z.input<typeof pickListFiltersSchema> = {}): Promise<Paged<PickListItem>> {
  const f = pickListFiltersSchema.parse(input);
  return withOrdersRead("orders.fulfil", async (tx) => {
    const conds: SQL[] = [sql`l.tenant_id = app.current_tenant_id()`];
    if (f.status) conds.push(sql`l.status = ${f.status}`);
    if (f.warehouseId) conds.push(sql`l.warehouse_id = ${f.warehouseId}::uuid`);
    const where = sql.join(conds, sql` and `);
    const [count] = await tx.execute<{ total: number }>(sql`select count(*)::int as total from public.pick_lists l where ${where}`);
    const rows = await tx.execute<HeadRow>(sql`
      select ${HEAD} from public.pick_lists l join public.warehouses w on w.tenant_id = l.tenant_id and w.id = l.warehouse_id
      where ${where} order by l.created_at desc, l.id limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    const counts = await tx.execute<{ id: string; items: number; batches: number }>(sql`
      select x.pick_list_id as id, count(distinct r.product_id)::int as items, count(distinct r.batch_id)::int as batches
      from public.pick_list_orders x
      join public.orders o on o.tenant_id = x.tenant_id and o.id = x.order_id and o.status not in ('cancelled', 'return_rto')
      cross join lateral app.order_pack_requirements(o.tenant_id, o.id, true) r
      where x.tenant_id = app.current_tenant_id() and x.pick_list_id in (select v::uuid from jsonb_array_elements_text(${JSON.stringify(rows.map((r) => r.id))}::jsonb) v)
      group by x.pick_list_id`);
    const byList = new Map(counts.map((c) => [c.id, c]));
    return { rows: rows.map((r) => headDto(r, byList.get(r.id) ?? { items: 0, batches: 0 })), total: count?.total ?? 0, page: f.page, pageSize: f.pageSize };
  });
}

/** Read off the snapshot taken with the order, so a later recipe change does not alter it. */
async function loadAssociatedItems(tx: DbTx, orderIds: readonly string[]): Promise<AssociatedItem[]> {
  const rows = await tx.execute<{ product_id: string; sku: string; name: string; uom: string; quantity: string }>(sql`
    select a.product_id, p.sku, p.name, p.uom, sum(a.quantity_needed)::text as quantity
    from public.order_associated_items a join public.products p on p.tenant_id = a.tenant_id and p.id = a.product_id
    where a.tenant_id = app.current_tenant_id() and a.order_id in (select x::uuid from jsonb_array_elements_text(${JSON.stringify(orderIds)}::jsonb) x)
    group by a.product_id, p.sku, p.name, p.uom order by p.sku`);
  return rows.map((r) => ({ productId: r.product_id, sku: r.sku, name: r.name, uom: r.uom, quantityNeeded: plain(r.quantity) }));
}

/** For a transaction that already checked orders.fulfil (the PDF route). */
export async function loadCombinedPickList(tx: DbTx, pickListId: string): Promise<CombinedPickList | null> {
  const [head] = await tx.execute<HeadRow>(sql`
    select ${HEAD} from public.pick_lists l join public.warehouses w on w.tenant_id = l.tenant_id and w.id = l.warehouse_id
    where l.tenant_id = app.current_tenant_id() and l.id = ${pickListId}::uuid`);
  if (!head) return null;
  const orderRows = await tx.execute<{ id: string; number: string; channel: string; status: string }>(sql`
    select o.id, ${orderNumber} as number, o.channel, o.status
    from public.pick_list_orders x join public.orders o on o.tenant_id = x.tenant_id and o.id = x.order_id
    where x.tenant_id = app.current_tenant_id() and x.pick_list_id = ${pickListId}::uuid order by number, o.id`);
  const orders: PickListOrder[] = orderRows.map((o) => ({ orderId: o.id, orderNumber: o.number, channel: o.channel, status: o.status, excluded: EXCLUDED.includes(o.status) }));
  const active = JSON.stringify(orders.filter((o) => !o.excluded).map((o) => o.orderId));
  const rows = await tx.execute<{
    order_id: string; number: string; product_id: string; sku: string; barcode: string | null; name: string; uom: string; bin_code: string | null; track_expiry: boolean;
    batch_id: string | null; batch_number: string | null; expiry_date: string | null; quantity: string; expired: boolean;
  }>(sql`
    select o.id as order_id, ${orderNumber} as number, r.product_id, p.sku, p.barcode, p.name, p.uom, b.code as bin_code, p.track_expiry,
           r.batch_id, s.batch_number, s.expiry_date::text as expiry_date, r.quantity::text as quantity, r.expired
    from public.orders o
    cross join lateral app.order_pack_requirements(o.tenant_id, o.id, true) r
    join public.products p on p.tenant_id = o.tenant_id and p.id = r.product_id
    left join public.stock_batches s on s.tenant_id = o.tenant_id and s.id = r.batch_id
    left join public.warehouse_product_settings ps on ps.tenant_id = o.tenant_id and ps.warehouse_id = ${head.warehouse_id}::uuid and ps.product_id = r.product_id
    left join public.warehouse_bins b on b.tenant_id = ps.tenant_id and b.id = ps.bin_id
    where o.tenant_id = app.current_tenant_id() and o.id in (select x::uuid from jsonb_array_elements_text(${active}::jsonb) x)`);
  const manual = await tx.execute<{ order_id: string; number: string; name: string; sku: string | null; quantity: string }>(sql`
    select o.id as order_id, ${orderNumber} as number, i.name, coalesce(i.external_sku, i.sku) as sku, i.quantity::text as quantity
    from public.orders o join public.order_items i on i.tenant_id = o.tenant_id and i.order_id = o.id and ${UNCOUNTED_ITEM}
    where o.tenant_id = app.current_tenant_id() and o.id in (select x::uuid from jsonb_array_elements_text(${active}::jsonb) x)
    order by number, i.line_no`);
  const lines = combinePickRows(
    rows.map(
      (r): PickRow => ({
        orderId: r.order_id, orderNumber: r.number, productId: r.product_id, sku: r.sku, barcode: r.barcode, name: r.name, uom: r.uom, binCode: r.bin_code,
        trackExpiry: r.track_expiry, batchId: r.batch_id, batchNumber: r.batch_number, expiryDate: r.expiry_date, quantity: r.quantity, expired: r.expired,
      })
    )
  );
  return {
    ...headDto(head, { items: new Set(lines.map((l) => l.productId)).size, batches: new Set(lines.flatMap((l) => l.batchId ?? [])).size }),
    warehouseName: head.warehouse_name,
    orders,
    lines,
    manualItems: manual.map((m): ManualItem => ({ orderId: m.order_id, orderNumber: m.number, name: m.name, sku: m.sku, quantity: plain(m.quantity) })),
    associatedItems: await loadAssociatedItems(tx, orders.filter((o) => !o.excluded).map((o) => o.orderId)),
    hasExpiredBatches: lines.some((l) => l.reservedBatchExpired),
  };
}

export async function getCombinedPickList(pickListId: string): Promise<CombinedPickList | null> {
  if (!UUID.test(pickListId)) return null;
  return withOrdersRead("orders.fulfil", (tx) => loadCombinedPickList(tx, pickListId));
}

/**
 * Orders one location can pick now, the most urgent first. app.pick_list_problems decides, so the list offers exactly what
 * app.rpc_pick_list_create accepts; `more` when there are others beyond the size of one pick list.
 */
export async function listOrdersReadyToPick(warehouseId: string): Promise<{ orders: ReadyOrder[]; more: boolean }> {
  if (!UUID.test(warehouseId)) return { orders: [], more: false };
  return withOrdersRead("orders.fulfil", async (tx) => {
    const rows = await tx.execute<{ id: string; number: string; channel: string; status: string; warehouse_id: string; store_name: string | null }>(sql`
      select o.id, ${orderNumber} as number, o.channel, o.status, o.warehouse_id,
             (select ms.name from public.manual_stores ms where ms.tenant_id = o.tenant_id and ms.id = o.manual_store_id) as store_name
      from public.orders o
      where o.tenant_id = app.current_tenant_id() and o.deleted_at is null and o.status in ('pending', 'confirmed') and not o.stock_short
        and o.warehouse_id = ${warehouseId}::uuid
        and not exists (select 1 from app.pick_list_problems(o.tenant_id, o.warehouse_id, array[o.id]))
      order by o.sla_due_at nulls last, coalesce(o.placed_at, o.created_at), o.id limit ${PICK_LIST_MAX_ORDERS + 1}`);
    return {
      orders: rows.slice(0, PICK_LIST_MAX_ORDERS).map((r) => ({ orderId: r.id, orderNumber: r.number, channel: r.channel, storeName: r.store_name, status: r.status, warehouseId: r.warehouse_id })),
      more: rows.length > PICK_LIST_MAX_ORDERS,
    };
  });
}

/** Which of the chosen orders are in the way, and why. Orders of another workspace look like missing ones. */
export async function loadPickListProblems(tx: DbTx, warehouseId: string, orderIds: readonly string[]): Promise<PickListProblem[]> {
  const rows = await tx.execute<{ order_id: string; number: string | null; reason: string }>(sql`
    select x.order_id, x.reason, (select ${orderNumber} from public.orders o where o.tenant_id = app.current_tenant_id() and o.id = x.order_id) as number
    from app.pick_list_problems(app.current_tenant_id(), ${warehouseId}::uuid,
      (select array_agg(v::uuid) from jsonb_array_elements_text(${JSON.stringify(orderIds)}::jsonb) v)) x`);
  return rows.map((r) => ({ orderId: r.order_id, orderNumber: r.number, reason: r.reason }));
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------
async function loadPackingDetail(tx: DbTx, orderId: string): Promise<OrderPackingDetail | null> {
  const [o] = await tx.execute<{
    id: string; number: string; status: string; warehouse_id: string | null; updated_at: DbTimestamp; shipping_name: string | null; channel: string;
    short: boolean; verified: boolean; packed_at: DbTimestamp | null;
  }>(sql`
    select o.id, ${orderNumber} as number, o.status, o.warehouse_id, o.updated_at, o.customer_name as shipping_name, o.channel,
           o.stock_short or exists (select 1 from public.order_items i where i.tenant_id = o.tenant_id and i.order_id = o.id and i.reserved_qty + i.fulfilled_qty - i.returned_qty < i.quantity
             and exists (select 1 from app.order_line_components(o.tenant_id, i.id))) as short,
           app.order_pack_verified(o.tenant_id, o.id) as verified,
           (select v.packed_at from public.order_pack_verifications v where v.tenant_id = o.tenant_id and v.order_id = o.id order by v.seq desc limit 1) as packed_at
    from public.orders o where o.tenant_id = app.current_tenant_id() and o.id = ${orderId}::uuid and o.deleted_at is null`);
  if (!o) return null;
  const rows = await tx.execute<{
    product_id: string; sku: string; barcode: string | null; name: string; uom: string; track_expiry: boolean;
    batch_id: string | null; batch_number: string | null; expiry_date: string | null; quantity: string; expired: boolean;
  }>(sql`
    select r.product_id, p.sku, p.barcode, p.name, p.uom, p.track_expiry, r.batch_id, s.batch_number, s.expiry_date::text as expiry_date, r.quantity::text as quantity, r.expired
    from app.order_pack_requirements(app.current_tenant_id(), ${orderId}::uuid) r
    join public.products p on p.tenant_id = app.current_tenant_id() and p.id = r.product_id
    left join public.stock_batches s on s.tenant_id = p.tenant_id and s.id = r.batch_id
    order by p.sku, s.expiry_date, s.batch_number, s.id`);
  const manual = await tx.execute<{ name: string; sku: string | null; quantity: string }>(sql`
    select i.name, coalesce(i.external_sku, i.sku) as sku, i.quantity::text as quantity from public.order_items i
    where i.tenant_id = app.current_tenant_id() and i.order_id = ${orderId}::uuid and ${UNCOUNTED_ITEM} order by i.line_no`);
  const items = new Map<string, PackingItem>();
  for (const r of rows) {
    const item = items.get(r.product_id) ?? {
      productId: r.product_id, sku: r.sku, barcode: r.barcode, name: r.name, uom: r.uom, requiredQty: "0", trackExpiry: r.track_expiry, reservedBatches: [],
    };
    item.requiredQty = formatUnits(parseUnits(item.requiredQty) + parseUnits(r.quantity));
    if (r.batch_id && r.batch_number && r.expiry_date) {
      item.reservedBatches.push({ batchId: r.batch_id, batchNumber: r.batch_number, expiryDate: r.expiry_date, requiredQty: plain(r.quantity), expired: r.expired });
    }
    items.set(r.product_id, item);
  }
  const requiredItems = [...items.values()];
  const blocked = !["confirmed", "packed"].includes(o.status)
    ? "status"
    : o.status === "packed" && o.verified
      ? "already_verified"
      : o.short
        ? "stock_not_reserved"
        : requiredItems.some((i) => i.reservedBatches.some((b) => b.expired))
          ? "reserved_batch_expired"
          : null;
  return {
    orderId: o.id,
    orderNumber: o.number,
    status: o.status,
    warehouseId: o.warehouse_id,
    updatedAt: toIso(o.updated_at),
    shippingName: o.shipping_name,
    channel: o.channel,
    requiredItems,
    manualItems: manual.map((m) => ({ name: m.name, sku: m.sku, quantity: plain(m.quantity) })),
    associatedItems: await loadAssociatedItems(tx, [o.id]),
    blocked,
    verifiedAt: o.verified && o.packed_at !== null ? toIso(o.packed_at) : null,
  };
}

/**
 * Finds the order behind a scanned code: its id, its own number, a store's number or a marketplace's number, in this workspace.
 * Live orders come before cancelled ones; several live orders with the same number are returned as `matches`.
 */
export async function getOrderPackingDetail(lookupCodeOrId: string): Promise<PackingLookup> {
  const parsed = packingLookupSchema.safeParse(lookupCodeOrId);
  if (!parsed.success) return { order: null, matches: [] };
  const code = parsed.data;
  return withOrdersRead("orders.fulfil", async (tx) => {
    if (UUID.test(code)) return { order: await loadPackingDetail(tx, code), matches: [] };
    const found = await tx.execute<{ id: string; number: string; channel: string; store_name: string | null; status: string; own: boolean }>(sql`
      select o.id, ${orderNumber} as number, o.channel, o.status, lower(o.order_number) is not distinct from lower(${code}) as own,
             (select ms.name from public.manual_stores ms where ms.tenant_id = o.tenant_id and ms.id = o.manual_store_id) as store_name
      from public.orders o
      where o.tenant_id = app.current_tenant_id() and o.deleted_at is null
        and (lower(o.order_number) = lower(${code}) or lower(btrim(o.store_order_ref)) = lower(${code}) or lower(o.external_order_id) = lower(${code}))
      order by (o.status = 'cancelled'), o.created_at desc limit 20`);
    const live = found.filter((r) => r.status !== "cancelled");
    const pool = live.length > 0 ? live : found.slice(0, 1);
    // Our own number names exactly one order.
    const own = pool.filter((r) => r.own);
    const hits = own.length === 1 ? own : pool;
    if (hits.length === 1) return { order: await loadPackingDetail(tx, hits[0].id), matches: [] };
    return { order: null, matches: hits.map((r) => ({ orderId: r.id, orderNumber: r.number, channel: r.channel, storeName: r.store_name, status: r.status })) };
  });
}
