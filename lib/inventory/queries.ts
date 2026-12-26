import "server-only";

import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { withCatalogRead } from "@/lib/catalog/queries";
import type { DbTx } from "@/lib/db";
import { rpcDto } from "@/lib/db/json";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";

import { classifyExpiry, rankFefo } from "./batches";
import { buildBuyingList, type BuyingFacts, type BuyingList } from "./buying-list";
import { countSummary, type StockCountStatus } from "./counts";
import type {
  ExpiringBatchesResult,
  OrderBatchAllocationDTO,
  ProductBatchesResult,
  StockBatchDTO,
  StockCountDetailDTO,
  StockCountListResult,
} from "./dto";
import { buyingListFiltersSchema, expiringBatchFiltersSchema, productBatchFiltersSchema, stockCountFiltersSchema } from "./schemas";

/**
 * Stage 3A reads: withCatalogRead() = verified session, DB-derived role, permission check, tenant transaction with RLS.
 * No query here selects a cost, except the buying list, where Postgres itself returns prices to managers only.
 */
type BatchRow = {
  id: string;
  product_id: string;
  sku: string;
  name: string;
  warehouse_id: string;
  warehouse_code: string;
  batch_number: string;
  mfg_date: string | null;
  expiry_date: string;
  expiry_warning_days: number;
  available: string;
  reserved: string;
  damaged: string;
  in_transit: string;
  today: string;
};

const BATCH_SELECT = sql`
  select sb.id, sb.product_id, p.sku, p.name, sb.warehouse_id, w.code as warehouse_code, sb.batch_number,
         sb.mfg_date::text as mfg_date, sb.expiry_date::text as expiry_date, p.expiry_warning_days,
         sb.available_qty::text as available, sb.reserved_qty::text as reserved, sb.damaged_qty::text as damaged,
         sb.in_transit_qty::text as in_transit, t.today::text as today
  from public.stock_batches sb
  cross join (select app.tenant_today(app.current_tenant_id()) as today) t
  join public.products p on p.tenant_id = sb.tenant_id and p.id = sb.product_id and p.deleted_at is null
  join public.warehouses w on w.tenant_id = sb.tenant_id and w.id = sb.warehouse_id
`;

function toBatch(r: BatchRow, fefoRank: number | null): StockBatchDTO {
  return {
    id: r.id,
    productId: r.product_id,
    sku: r.sku,
    name: r.name,
    warehouseId: r.warehouse_id,
    warehouseCode: r.warehouse_code,
    batchNumber: r.batch_number,
    mfgDate: r.mfg_date,
    expiryDate: r.expiry_date,
    ...classifyExpiry(r.expiry_date, r.today, Number(r.expiry_warning_days)),
    fefoRank,
    availableQty: r.available,
    reservedQty: r.reserved,
    damagedQty: r.damaged,
    inTransitQty: r.in_transit,
  };
}

async function tenantToday(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ today: string }>(sql`select app.tenant_today(app.current_tenant_id())::text as today`);
  const today = rows[0]?.today;
  if (!today) throw new Error("tenant_today returned no row");
  return today;
}

/** Every batch of one product, first expiry first. Any role that sees stock. */
export async function listProductBatches(input: z.input<typeof productBatchFiltersSchema>): Promise<ProductBatchesResult> {
  const f = productBatchFiltersSchema.parse(input);
  return withCatalogRead("inventory.view", async (tx) => {
    const parts: SQL[] = [sql`sb.product_id = ${f.productId}::uuid`];
    if (f.warehouseId) parts.push(sql`sb.warehouse_id = ${f.warehouseId}::uuid`);
    if (!f.includeEmpty) parts.push(sql`sb.available_qty + sb.reserved_qty + sb.damaged_qty + sb.in_transit_qty > 0`);
    const rows = await tx.execute<BatchRow>(sql`${BATCH_SELECT} where ${sql.join(parts, sql` and `)} order by w.code, sb.expiry_date, sb.id limit 1000`);
    const today = rows[0]?.today ?? (await tenantToday(tx));
    const ranks = rankFefo(
      rows.map((r) => ({ id: r.id, warehouseId: r.warehouse_id, expiryDate: r.expiry_date, availableQty: r.available })),
      today
    );
    return { today, batches: rows.map((r) => toBatch(r, ranks.get(r.id) ?? null)) };
  });
}

/** Batches on the shelf that expired, or expire within their product's own warning days. */
export async function listExpiringBatches(input: Partial<z.input<typeof expiringBatchFiltersSchema>> = {}): Promise<ExpiringBatchesResult> {
  const f = expiringBatchFiltersSchema.parse(input);
  return withCatalogRead("inventory.view", async (tx) => {
    const parts: SQL[] = [sql`sb.available_qty + sb.reserved_qty > 0`];
    if (f.warehouseId) parts.push(sql`sb.warehouse_id = ${f.warehouseId}::uuid`);
    if (f.q) parts.push(sql`(strpos(lower(p.sku), lower(${f.q})) > 0 or strpos(lower(p.name), lower(${f.q})) > 0 or strpos(lower(sb.batch_number), lower(${f.q})) > 0)`);
    const where = sql.join(parts, sql` and `);
    const load = (range: SQL) =>
      tx.execute<BatchRow & { total: number }>(sql`
        select q.*, (count(*) over ())::int as total from (${BATCH_SELECT} where ${where} and ${range}) q
        order by q.expiry_date, q.sku, q.id limit ${f.limit}`);
    const expired = await load(sql`sb.expiry_date < t.today`);
    const soon = await load(sql`sb.expiry_date between t.today and t.today + p.expiry_warning_days`);
    return {
      today: expired[0]?.today ?? soon[0]?.today ?? (await tenantToday(tx)),
      expired: expired.map((r) => toBatch(r, null)),
      expiringSoon: soon.map((r) => toBatch(r, null)),
      totals: { expired: expired[0]?.total ?? 0, expiringSoon: soon[0]?.total ?? 0 },
    };
  });
}

/** For packing, returns and "Reallocate batches". Stock roles only (RLS hides the table from everyone else too). */
export async function listOrderBatchAllocations(orderId: string): Promise<OrderBatchAllocationDTO[]> {
  const { productId: id } = productBatchFiltersSchema.pick({ productId: true }).parse({ productId: orderId });
  return withCatalogRead("inventory.ledger", async (tx) => {
    const rows = await tx.execute<{
      batch_id: string; product_id: string; sku: string; batch_number: string; expiry_date: string;
      reserved: string; fulfilled: string; returned: string; returnable: string; must_reallocate: boolean; expired: boolean;
    }>(sql`
      select a.batch_id, a.product_id, p.sku, sb.batch_number, sb.expiry_date::text as expiry_date, a.reserved_qty::text as reserved,
             a.fulfilled_qty::text as fulfilled, a.returned_qty::text as returned, (a.fulfilled_qty - a.returned_qty)::text as returnable,
             a.reserved_qty > 0 and sb.expiry_date < app.tenant_today(a.tenant_id) as must_reallocate,
             a.reserved_qty + a.fulfilled_qty > a.returned_qty and sb.expiry_date < app.tenant_today(a.tenant_id) as expired
      from public.stock_batch_allocations a
      join public.stock_batches sb on sb.tenant_id = a.tenant_id and sb.id = a.batch_id
      join public.products p on p.tenant_id = a.tenant_id and p.id = a.product_id
      where a.reference_type = 'order' and a.reference_id = ${id}::uuid and a.reserved_qty + a.fulfilled_qty > 0
      order by p.sku, sb.expiry_date, sb.id`);
    return rows.map((r) => ({
      batchId: r.batch_id,
      productId: r.product_id,
      sku: r.sku,
      batchNumber: r.batch_number,
      expiryDate: r.expiry_date,
      reservedQty: r.reserved,
      fulfilledQty: r.fulfilled,
      returnedQty: r.returned,
      returnableQty: r.returnable,
      mustReallocate: r.must_reallocate,
      expired: r.expired,
    }));
  });
}

// ---------------------------------------------------------------------------
// Buying list
// ---------------------------------------------------------------------------
/** Shared with createDraftPoFromBuyingListAction, which reads the list again inside its own transaction. */
export async function loadBuyingList(tx: DbTx, warehouseId: string | null, costVisible: boolean): Promise<BuyingList> {
  const rows = await tx.execute<{ r: unknown }>(sql`select app.buying_list_facts(${warehouseId}::uuid) as r`);
  const facts = rpcDto<{ truncated: boolean; items: BuyingFacts[] }>(rows[0]?.r, "buying_list_facts");
  return buildBuyingList(facts.items, { truncated: facts.truncated, costVisible });
}

export async function getBuyingList(input: z.input<typeof buyingListFiltersSchema> = {}): Promise<BuyingList> {
  const f = buyingListFiltersSchema.parse(input);
  return withCatalogRead("procurement.buying_list", (tx, ctx) => loadBuyingList(tx, f.warehouseId ?? null, ctx.costVisible));
}

// ---------------------------------------------------------------------------
// Stock counts
// ---------------------------------------------------------------------------
/** Warehouse staff never see colleagues' email addresses. */
const personName = (alias: SQL) => sql`(case when app.current_role() = 'warehouse_staff' then ${alias}.full_name else coalesce(${alias}.full_name, ${alias}.email) end)`;
const isoOrNull = (v: DbTimestamp | null) => (v === null ? null : toIso(v));

export async function listStockCountSessions(input: Partial<z.input<typeof stockCountFiltersSchema>> = {}): Promise<StockCountListResult> {
  const f = stockCountFiltersSchema.parse(input);
  return withCatalogRead("inventory.count", async (tx) => {
    const parts: SQL[] = [sql`true`];
    if (f.status) parts.push(sql`s.status = ${f.status}`);
    if (f.warehouseId) parts.push(sql`s.warehouse_id = ${f.warehouseId}::uuid`);
    const where = sql.join(parts, sql` and `);
    const rows = await tx.execute<{
      id: string; count_number: string; status: StockCountStatus; warehouse_id: string; warehouse_code: string; bin_code: string | null;
      lines: number; counted: number; variances: number; created_by_name: string | null; created_at: DbTimestamp; submitted_at: DbTimestamp | null;
      posted_at: DbTimestamp | null; updated_at: DbTimestamp;
    }>(sql`
      select s.id, s.count_number, s.status, s.warehouse_id, w.code as warehouse_code, b.code as bin_code, l.lines, l.counted, l.variances,
             ${personName(sql`u`)} as created_by_name, s.created_at, s.submitted_at, s.posted_at, s.updated_at
      from public.stock_count_sessions s
      join public.warehouses w on w.tenant_id = s.tenant_id and w.id = s.warehouse_id
      left join public.warehouse_bins b on b.tenant_id = s.tenant_id and b.id = s.bin_id
      left join public.users u on u.id = s.created_by
      cross join lateral (
        select count(*)::int as lines, count(cl.counted_qty)::int as counted, (count(*) filter (where cl.variance_qty <> 0))::int as variances
        from public.stock_count_lines cl where cl.tenant_id = s.tenant_id and cl.session_id = s.id
      ) l
      where ${where}
      order by s.created_at desc, s.id
      limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    const total = await tx.execute<{ n: number }>(sql`select count(*)::int as n from public.stock_count_sessions s where ${where}`);
    return {
      rows: rows.map((r) => ({
        id: r.id,
        countNumber: r.count_number,
        status: r.status,
        warehouseId: r.warehouse_id,
        warehouseCode: r.warehouse_code,
        binCode: r.bin_code,
        lineCount: r.lines,
        countedCount: r.counted,
        varianceCount: r.variances,
        createdByName: r.created_by_name,
        createdAt: toIso(r.created_at),
        submittedAt: isoOrNull(r.submitted_at),
        postedAt: isoOrNull(r.posted_at),
        updatedAt: toIso(r.updated_at),
      })),
      total: total[0]?.n ?? 0,
      page: f.page,
      pageSize: f.pageSize,
    };
  });
}

export async function getStockCountSession(sessionId: string): Promise<StockCountDetailDTO | null> {
  const parsed = productBatchFiltersSchema.shape.productId.safeParse(sessionId);
  if (!parsed.success) return null;
  return withCatalogRead("inventory.count", async (tx) => {
    const heads = await tx.execute<{
      id: string; count_number: string; status: StockCountStatus; warehouse_id: string; warehouse_code: string; bin_code: string | null; notes: string | null;
      created_by_name: string | null; submitted_by_name: string | null; approved_by_name: string | null; cancel_reason: string | null;
      created_at: DbTimestamp; submitted_at: DbTimestamp | null; posted_at: DbTimestamp | null; cancelled_at: DbTimestamp | null; updated_at: DbTimestamp;
    }>(sql`
      select s.id, s.count_number, s.status, s.warehouse_id, w.code as warehouse_code, b.code as bin_code, s.notes,
             ${personName(sql`uc`)} as created_by_name, ${personName(sql`us`)} as submitted_by_name, ${personName(sql`ua`)} as approved_by_name,
             s.cancel_reason, s.created_at, s.submitted_at, s.posted_at, s.cancelled_at, s.updated_at
      from public.stock_count_sessions s
      join public.warehouses w on w.tenant_id = s.tenant_id and w.id = s.warehouse_id
      left join public.warehouse_bins b on b.tenant_id = s.tenant_id and b.id = s.bin_id
      left join public.users uc on uc.id = s.created_by
      left join public.users us on us.id = s.submitted_by
      left join public.users ua on ua.id = s.approved_by
      where s.id = ${parsed.data}::uuid`);
    const s = heads[0];
    if (!s) return null;
    const open = s.status !== "posted" && s.status !== "cancelled";
    const lines = await tx.execute<{
      id: string; product_id: string; sku: string; name: string; uom: string; barcode: string | null; batch_id: string | null; batch_number: string | null;
      expiry_date: string | null; expected: string; counted: string | null; variance: string | null; reason: string | null; counted_by_name: string | null;
      counted_at: DbTimestamp | null; on_hand: string; moved: boolean;
    }>(sql`
      select l.id, l.product_id, p.sku, p.name, p.uom, p.barcode, l.batch_id, sb.batch_number, sb.expiry_date::text as expiry_date,
             l.expected_qty::text as expected, l.counted_qty::text as counted, l.variance_qty::text as variance, l.reason,
             ${personName(sql`u`)} as counted_by_name, l.counted_at,
             h.on_hand::text as on_hand, h.on_hand <> l.expected_qty as moved
      from public.stock_count_lines l
      cross join lateral (select case when ${open} then app.stock_on_hand(l.tenant_id, ${s.warehouse_id}::uuid, l.product_id, l.batch_id) else l.expected_qty end as on_hand) h
      join public.products p on p.tenant_id = l.tenant_id and p.id = l.product_id
      left join public.stock_batches sb on sb.tenant_id = l.tenant_id and sb.id = l.batch_id
      left join public.users u on u.id = l.counted_by
      where l.session_id = ${s.id}::uuid
      order by p.sku, sb.expiry_date, l.id`);
    return {
      id: s.id,
      countNumber: s.count_number,
      status: s.status,
      warehouseId: s.warehouse_id,
      warehouseCode: s.warehouse_code,
      binCode: s.bin_code,
      notes: s.notes,
      createdByName: s.created_by_name,
      submittedByName: s.submitted_by_name,
      approvedByName: s.approved_by_name,
      cancelReason: s.cancel_reason,
      createdAt: toIso(s.created_at),
      submittedAt: isoOrNull(s.submitted_at),
      postedAt: isoOrNull(s.posted_at),
      cancelledAt: isoOrNull(s.cancelled_at),
      updatedAt: toIso(s.updated_at),
      summary: countSummary(lines.map((l) => ({ expectedQty: l.expected, countedQty: l.counted }))),
      lines: lines.map((l) => ({
        id: l.id,
        productId: l.product_id,
        sku: l.sku,
        name: l.name,
        uom: l.uom,
        barcode: l.barcode,
        batch: l.batch_id && l.batch_number && l.expiry_date ? { id: l.batch_id, batchNumber: l.batch_number, expiryDate: l.expiry_date } : null,
        expectedQty: l.expected,
        countedQty: l.counted,
        varianceQty: l.variance,
        reason: l.reason,
        countedByName: l.counted_by_name,
        countedAt: isoOrNull(l.counted_at),
        stockMoved: l.moved,
        onHandQty: l.on_hand,
      })),
    };
  });
}
