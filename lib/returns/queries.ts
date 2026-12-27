import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import type { DbTx } from "@/lib/db";
import { rpcDto } from "@/lib/db/json";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import type { FilterInput } from "@/lib/filter-input";
import { withOrdersRead } from "@/lib/orders/queries";

import type { ClaimDto, Page, RefundDto, RefundQuote, ReturnableLine, ReturnDetail, ReturnListItem, ReturnMoney } from "./dto";
import { claimFiltersSchema, returnFiltersSchema, type ClaimStatus, type RefundMethod, type ReturnResolution, type ReturnSource, type ReturnStatus } from "./schemas";

/**
 * Returns desk reads. withOrdersRead() = verified session, role from Postgres, permission check, tenant transaction; RLS then
 * limits a sales rep to returns of their own orders. Refund amounts are not granted to the app role at all: they come from
 * app.return_request_money(), which refuses warehouse staff.
 */
const like = (v: string) => `%${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const window = (p: { page: number; pageSize: number }): SQL => sql`limit ${p.pageSize} offset ${(p.page - 1) * p.pageSize}`;
const iso = (v: DbTimestamp | null): string | null => (v === null ? null : toIso(v));

function toPage<R extends { total_rows: string }, T>(rows: readonly R[], p: { page: number; pageSize: number }, map: (r: R) => T): Page<T> {
  return { rows: rows.map(map), totalRows: Number(rows[0]?.total_rows ?? 0), page: p.page, pageSize: p.pageSize };
}

type ReturnRow = {
  id: string;
  return_number: string;
  order_id: string;
  order_ref: string | null;
  channel: string | null;
  customer_name: string | null;
  source: ReturnSource;
  status: ReturnStatus;
  resolution_type: ReturnResolution | null;
  reason: string;
  units_requested: string;
  units_received: string;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};
const RETURN_COLUMNS = sql`
  r.id, r.return_number, r.order_id, coalesce(o.order_number, o.external_order_id) as order_ref, o.channel, o.customer_name, r.source, r.status,
  r.resolution_type, r.reason, u.requested::text as units_requested, u.received::text as units_received, r.created_at, r.updated_at`;
const RETURN_FROM = sql`
  public.return_requests r
  left join public.orders o on o.tenant_id = r.tenant_id and o.id = r.order_id
  cross join lateral (
    select coalesce(sum(x.requested_qty), 0) as requested, coalesce(sum(x.received_good_qty + x.received_damaged_qty), 0) as received
    from public.return_request_items x where x.tenant_id = r.tenant_id and x.return_request_id = r.id) u`;

const toReturn = (r: ReturnRow): ReturnListItem => ({
  id: r.id,
  returnNumber: r.return_number,
  orderId: r.order_id,
  orderRef: r.order_ref,
  channel: r.channel,
  customerName: r.customer_name,
  source: r.source,
  status: r.status,
  resolution: r.resolution_type,
  reason: r.reason,
  unitsRequested: r.units_requested,
  unitsReceived: r.units_received,
  createdAt: toIso(r.created_at),
  updatedAt: toIso(r.updated_at),
});

export async function listReturnRequests(filters: FilterInput<typeof returnFiltersSchema> = {}): Promise<Page<ReturnListItem>> {
  const f = returnFiltersSchema.parse(filters);
  return withOrdersRead("returns.view", async (tx) => {
    const rows = await tx.execute<ReturnRow & { total_rows: string }>(sql`
      select ${RETURN_COLUMNS}, count(*) over () as total_rows from ${RETURN_FROM}
      where true
        ${f.status ? sql`and r.status = ${f.status}` : sql``}
        ${f.source ? sql`and r.source = ${f.source}` : sql``}
        ${f.resolution ? sql`and r.resolution_type = ${f.resolution}` : sql``}
        ${f.orderId ? sql`and r.order_id = ${f.orderId}::uuid` : sql``}
        ${f.q ? sql`and (r.return_number ilike ${like(f.q)} or o.order_number ilike ${like(f.q)} or o.external_order_id ilike ${like(f.q)}
          or o.store_order_ref ilike ${like(f.q)} or o.customer_name ilike ${like(f.q)})` : sql``}
      order by r.created_at desc, r.id ${window(f)}`);
    return toPage(rows, f, toReturn);
  });
}

type ClaimRow = {
  id: string;
  return_request_id: string;
  return_number: string;
  order_id: string;
  order_ref: string | null;
  channel: string;
  claim_status: ClaimStatus;
  claim_reference: string | null;
  currency: string;
  claimed_amount: string;
  reimbursed_amount: string | null;
  evidence_notes: string | null;
  submitted_at: DbTimestamp | null;
  resolved_at: DbTimestamp | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};
const CLAIM_COLUMNS = sql`
  c.id, c.return_request_id, r.return_number, c.order_id, coalesce(o.order_number, o.external_order_id) as order_ref, c.channel, c.claim_status,
  c.claim_reference, c.currency::text as currency, c.claimed_amount::text as claimed_amount, c.reimbursed_amount::text as reimbursed_amount,
  c.evidence_notes, c.submitted_at, c.resolved_at, c.created_at, c.updated_at`;
const CLAIM_FROM = sql`
  public.marketplace_claims c
  join public.return_requests r on r.tenant_id = c.tenant_id and r.id = c.return_request_id
  left join public.orders o on o.tenant_id = c.tenant_id and o.id = c.order_id`;
const toClaim = (r: ClaimRow): ClaimDto => ({
  id: r.id,
  returnRequestId: r.return_request_id,
  returnNumber: r.return_number,
  orderId: r.order_id,
  orderRef: r.order_ref,
  channel: r.channel,
  status: r.claim_status,
  claimReference: r.claim_reference,
  currency: r.currency,
  claimedAmount: r.claimed_amount,
  reimbursedAmount: r.reimbursed_amount,
  evidenceNotes: r.evidence_notes,
  submittedAt: iso(r.submitted_at),
  resolvedAt: iso(r.resolved_at),
  createdAt: toIso(r.created_at),
  updatedAt: toIso(r.updated_at),
});

export async function listMarketplaceClaims(filters: FilterInput<typeof claimFiltersSchema> = {}): Promise<Page<ClaimDto>> {
  const f = claimFiltersSchema.parse(filters);
  return withOrdersRead("returns.view_claims", async (tx) => {
    const rows = await tx.execute<ClaimRow & { total_rows: string }>(sql`
      select ${CLAIM_COLUMNS}, count(*) over () as total_rows from ${CLAIM_FROM}
      where true
        ${f.status ? sql`and c.claim_status = ${f.status}` : sql``}
        ${f.channel ? sql`and c.channel = ${f.channel}` : sql``}
        ${f.q ? sql`and (c.claim_reference ilike ${like(f.q)} or r.return_number ilike ${like(f.q)} or o.order_number ilike ${like(f.q)}
          or o.external_order_id ilike ${like(f.q)})` : sql``}
      order by c.created_at desc, c.id ${window(f)}`);
    return toPage(rows, f, toClaim);
  });
}

async function loadRefunds(tx: DbTx, where: SQL): Promise<RefundDto[]> {
  const rows = await tx.execute<{
    id: string; invoice_id: string; credit_note_id: string | null; method: RefundMethod; amount: string; currency: string; reference_utr: string | null; created_at: DbTimestamp;
  }>(sql`
    select p.id, p.invoice_id, p.credit_note_id, p.method, p.amount::text as amount, p.currency::text as currency, p.reference_utr, p.created_at
    from public.payment_refunds p where ${where} order by p.created_at, p.id limit 200`);
  return rows.map((p) => ({
    id: p.id, invoiceId: p.invoice_id, creditNoteId: p.credit_note_id, method: p.method, amount: p.amount, currency: p.currency, reference: p.reference_utr,
    createdAt: toIso(p.created_at),
  }));
}

/** Every refund on one invoice, whichever screen recorded it. */
export async function listInvoiceRefunds(invoiceId: string): Promise<RefundDto[]> {
  return withOrdersRead("invoices.view", (tx) => loadRefunds(tx, sql`p.invoice_id = ${invoiceId}::uuid`));
}

export async function getReturnRequestDetail(returnRequestId: string): Promise<ReturnDetail | null> {
  return withOrdersRead("returns.view", async (tx, ctx) => {
    const id = sql`${returnRequestId}::uuid`;
    const rows = await tx.execute<
      ReturnRow & {
        warehouse_id: string; warehouse_code: string | null; notes: string | null; decision_reason: string | null; resolved_at: DbTimestamp | null;
        replacement_order_id: string | null; replacement_number: string | null; credit_note_id: string | null;
      }
    >(sql`
      select ${RETURN_COLUMNS}, r.warehouse_id, w.code as warehouse_code, r.notes, r.decision_reason, r.resolved_at, r.replacement_order_id,
        n.order_number as replacement_number, r.credit_note_id
      from ${RETURN_FROM}
      left join public.warehouses w on w.tenant_id = r.tenant_id and w.id = r.warehouse_id
      left join public.orders n on n.tenant_id = r.tenant_id and n.id = r.replacement_order_id
      where r.id = ${id}`);
    const r = rows[0];
    if (!r) return null;
    const items = await tx.execute<{
      id: string; order_item_id: string; product_id: string | null; sku: string | null; name: string; combo_sku: string | null; combo_name: string | null;
      track_expiry: boolean; requested: string; good: string; damaged: string; remaining: string; batch_number: string | null; expiry_date: string | null;
    }>(sql`
      select x.id, x.order_item_id, coalesce(x.component_product_id, x.product_id) as product_id,
        case when x.component_product_id is null then i.sku else c.sku end as sku,
        coalesce(case when x.component_product_id is null then i.name else c.name end, '') as name,
        case when x.component_product_id is not null then i.sku end as combo_sku, case when x.component_product_id is not null then i.name end as combo_name,
        coalesce(p.track_expiry, false) as track_expiry, x.requested_qty::text as requested, x.received_good_qty::text as good,
        x.received_damaged_qty::text as damaged, (x.requested_qty - x.received_good_qty - x.received_damaged_qty)::text as remaining,
        b.batch_number, b.expiry_date::text as expiry_date
      from public.return_request_items x
      join public.order_items i on i.tenant_id = x.tenant_id and i.id = x.order_item_id
      left join public.products p on p.tenant_id = x.tenant_id and p.id = coalesce(x.component_product_id, x.product_id)
      left join public.order_item_components c on c.tenant_id = x.tenant_id and c.order_item_id = x.order_item_id and c.component_product_id = x.component_product_id
      left join public.stock_batches b on b.tenant_id = x.tenant_id and b.id = x.batch_id
      where x.return_request_id = ${id} order by i.line_no, c.sku nulls first, x.id`);
    return {
      ...toReturn(r),
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code,
      notes: r.notes,
      decisionReason: r.decision_reason,
      resolvedAt: iso(r.resolved_at),
      replacementOrderId: r.replacement_order_id,
      replacementOrderNumber: r.replacement_number,
      items: items.map((x) => ({
        id: x.id, orderItemId: x.order_item_id, productId: x.product_id, sku: x.sku, name: x.name, comboSku: x.combo_sku, comboName: x.combo_name,
        trackExpiry: x.track_expiry, requestedQty: x.requested, receivedGoodQty: x.good, receivedDamagedQty: x.damaged, remainingQty: x.remaining,
        batchNumber: x.batch_number, expiryDate: x.expiry_date,
      })),
      money: ctx.canViewMoney ? await loadMoney(tx, id, r.credit_note_id, can(ctx.role, "returns.view_claims")) : null,
    };
  });
}

async function loadMoney(tx: DbTx, id: SQL, creditNoteId: string | null, fullView: boolean): Promise<ReturnMoney> {
  const amounts = await tx.execute<{ item_id: string; amount: string }>(
    sql`select m.item_id, m.unit_refund_amount::text as amount from app.return_request_money(${id}) m`
  );
  const order = await tx.execute<{ currency: string }>(sql`
    select o.currency::text as currency from public.return_requests r join public.orders o on o.tenant_id = r.tenant_id and o.id = r.order_id where r.id = ${id}`);
  const quote = fullView ? (await tx.execute<{ r: unknown }>(sql`select app.rpc_return_refund_quote(${id}) as r`))[0]?.r : null;
  const claims = fullView ? await tx.execute<ClaimRow>(sql`select ${CLAIM_COLUMNS} from ${CLAIM_FROM} where c.return_request_id = ${id}`) : [];
  const notes = creditNoteId
    ? await tx.execute<{ id: string; credit_number: string; amount: string }>(
        sql`select n.id, n.credit_number, n.amount::text as amount from public.credit_notes n where n.id = ${creditNoteId}::uuid`
      )
    : [];
  const note = notes[0];
  return {
    currency: order[0]?.currency ?? "",
    unitRefundAmounts: Object.fromEntries(amounts.map((a) => [a.item_id, a.amount])),
    quote: quote ? rpcDto<NonNullable<RefundQuote>>(quote, "rpc_return_refund_quote") : null,
    creditNote: note ? { id: note.id, creditNumber: note.credit_number, amount: note.amount } : null,
    refunds: await loadRefunds(tx, creditNoteId ? sql`(p.return_request_id = ${id} or p.credit_note_id = ${creditNoteId}::uuid)` : sql`p.return_request_id = ${id}`),
    claim: claims[0] ? toClaim(claims[0]) : null,
  };
}

/** What can still come back on an order: shipped, less returned at any desk, less what open requests wait for. */
export async function listReturnableLines(orderId: string): Promise<ReturnableLine[]> {
  return withOrdersRead("returns.create", async (tx) => {
    const rows = await tx.execute<{ order_item_id: string; component_id: string | null; sku: string | null; name: string; combo_name: string | null; open_qty: string }>(sql`
      select l.* from (
        select i.id as order_item_id, c.component_product_id as component_id, case when c.id is null then i.sku else c.sku end as sku,
          case when c.id is null then i.name else c.name end as name, case when c.id is not null then i.name end as combo_name,
          app.return_open_qty(i.tenant_id, i.id, c.component_product_id)::text as open_qty, i.line_no
        from public.orders o
        join public.order_items i on i.tenant_id = o.tenant_id and i.order_id = o.id
        left join public.order_item_components c on c.tenant_id = i.tenant_id and c.order_item_id = i.id
        where o.id = ${orderId}::uuid and o.deleted_at is null and o.status in ('shipped', 'delivered', 'return_rto')
          and not app.product_is_service(i.tenant_id, i.product_id)) l
      where l.open_qty::numeric > 0 order by l.line_no, l.sku`);
    return rows.map((r) => ({
      orderItemId: r.order_item_id, componentProductId: r.component_id, sku: r.sku, name: r.name, comboName: r.combo_name, returnableQty: r.open_qty,
    }));
  });
}
