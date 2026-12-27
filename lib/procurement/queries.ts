import "server-only";

import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import type { DbTx } from "@/lib/db";
import { rpcDto } from "@/lib/db/json";
import type { FilterInput } from "@/lib/filter-input";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { withOrdersRead } from "@/lib/orders/queries";
import { flagIs, oneOf, oneOfIds } from "@/lib/search/compile";
import { defineList, requestFromParams, searchRows, type ListSource } from "@/lib/search/engine";

import { AGING_BUCKETS, type AgingTotals } from "./costing";
import type {
  AgingSummary,
  InventoryValuation,
  Page,
  PayableRow,
  PayablesReport,
  PurchaseOrderDetail,
  PurchaseOrderListItem,
  PurchaseReceiptDto,
  ReceivableRow,
  ReceivablesReport,
  ReceivingDetail,
  ReceivingListItem,
  SupplierContact,
  SupplierDetail,
  SupplierListItem,
} from "./dto";
import {
  purchaseOrderFiltersSchema,
  receivingFiltersSchema,
  supplierFiltersSchema,
  valuationFiltersSchema,
  type PurchaseOrderStatus,
} from "./schemas";

/**
 * Procurement reads. withOrdersRead() = verified session, DB-derived role, permission check, tenant
 * transaction; RLS then hides every priced table from warehouse staff, sales reps and viewers.
 */
const escapeLike = (v: string) => `%${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const window = (p: { page: number; pageSize: number }): SQL => sql`limit ${p.pageSize} offset ${(p.page - 1) * p.pageSize}`;

function toPage<R extends { total_rows: string }, T>(rows: readonly R[], p: { page: number; pageSize: number }, map: (r: R) => T): Page<T> {
  return { rows: rows.map(map), totalRows: Number(rows[0]?.total_rows ?? 0), page: p.page, pageSize: p.pageSize };
}

// ---------------------------------------------------------------------------
// Suppliers
// ---------------------------------------------------------------------------
type SupplierRow = {
  id: string;
  name: string;
  currency: string;
  contact: Record<string, unknown>;
  tax_id: string | null;
  payment_terms_days: number;
  lead_time_days: number;
  notes: string | null;
  product_count: number;
  open_pos: number;
  updated_at: DbTimestamp;
};
const SUPPLIER_COLUMNS = sql`
  s.id, s.name, s.currency::text as currency, s.contact, s.tax_id, s.payment_terms_days, s.lead_time_days, s.notes, s.updated_at,
  (select count(*)::int from public.supplier_products sp where sp.supplier_id = s.id) as product_count,
  (select count(*)::int from public.purchase_orders po where po.supplier_id = s.id and po.deleted_at is null
     and po.status in ('draft', 'sent', 'partially_received')) as open_pos`;

function toContact(v: Record<string, unknown>): SupplierContact {
  const text = (k: string) => (typeof v[k] === "string" && v[k] !== "" ? (v[k] as string) : null);
  return { name: text("name"), email: text("email"), phone: text("phone"), address: text("address") };
}
const toSupplier = (r: SupplierRow): SupplierListItem => ({
  id: r.id, name: r.name, currency: r.currency, contact: toContact(r.contact), taxId: r.tax_id, paymentTermsDays: r.payment_terms_days,
  leadTimeDays: r.lead_time_days, productCount: r.product_count, openPurchaseOrders: r.open_pos, updatedAt: toIso(r.updated_at),
});

const OPEN_ORDERS = sql`exists (select 1 from public.purchase_orders po where po.tenant_id = s.tenant_id and po.supplier_id = s.id
  and po.deleted_at is null and po.status in ('draft', 'sent', 'partially_received'))`;

export const SUPPLIER_LIST = defineList("suppliers", "main", {
  read: (fn) => withOrdersRead("procurement.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`select ${SUPPLIER_COLUMNS} from public.suppliers s`,
  toDto: (r: SupplierRow) => toSupplier(r),
  binding: {
    from: sql`public.suppliers s`,
    root: sql`s`,
    base: sql`s.deleted_at is null`,
    q: (like) => sql`s.name ilike ${like} or s.tax_id ilike ${like}`,
    filters: { openOrders: flagIs(OPEN_ORDERS), currency: oneOf(sql`s.currency`) },
    fields: { name: sql`s.name`, taxId: sql`s.tax_id`, paymentTermsDays: sql`s.payment_terms_days`, leadTimeDays: sql`s.lead_time_days`, createdAt: { at: sql`s.created_at` } },
    groups: { currency: { key: sql`s.currency`, label: sql`s.currency::text` }, paymentTermsDays: { key: sql`s.payment_terms_days`, label: sql`s.payment_terms_days::text` } },
    sorts: { name: sql`lower(s.name)`, leadTimeDays: sql`s.lead_time_days`, createdAt: sql`s.created_at` },
    tie: sql`s.id`,
  },
});

/** The older page shape; bad values in a link fall back instead of failing. */
async function legacyPage<T>(source: ListSource<never, T>, f: object): Promise<Page<T>> {
  const { total, ...page } = await searchRows(source as ListSource<Record<string, unknown>, T>, requestFromParams(source, f));
  return { ...page, totalRows: total };
}

export function listSuppliers(filters: z.input<typeof supplierFiltersSchema> = {}): Promise<Page<SupplierListItem>> {
  return legacyPage(SUPPLIER_LIST, supplierFiltersSchema.parse(filters));
}

/** For the currency filter: the ones in use, whatever the page shows. */
export async function listSupplierCurrencies(): Promise<string[]> {
  return withOrdersRead("procurement.view", async (tx) => {
    const rows = await tx.execute<{ currency: string }>(sql`select distinct s.currency::text as currency from public.suppliers s where s.deleted_at is null order by 1`);
    return rows.map((r) => r.currency.trim());
  });
}

export async function getSupplier(supplierId: string): Promise<SupplierDetail | null> {
  return withOrdersRead("procurement.view", async (tx) => {
    const rows = await tx.execute<SupplierRow>(sql`select ${SUPPLIER_COLUMNS} from public.suppliers s where s.id = ${supplierId}::uuid and s.deleted_at is null`);
    const row = rows[0];
    if (!row) return null;
    const products = await tx.execute<{
      product_id: string; sku: string; name: string; supplier_sku: string | null; default_price: string | null; lead_time_days: number | null; is_preferred: boolean;
    }>(sql`
      select sp.product_id, p.sku, p.name, sp.supplier_sku, sp.default_price::text as default_price, sp.lead_time_days, sp.is_preferred
      from public.supplier_products sp join public.products p on p.id = sp.product_id and p.deleted_at is null
      where sp.supplier_id = ${supplierId}::uuid order by p.sku limit 500`);
    return {
      ...toSupplier(row),
      notes: row.notes,
      products: products.map((p) => ({
        productId: p.product_id, sku: p.sku, name: p.name, supplierSku: p.supplier_sku, defaultPrice: p.default_price, leadTimeDays: p.lead_time_days,
        isPreferred: p.is_preferred,
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// Purchase orders (managers)
// ---------------------------------------------------------------------------
type PoRow = {
  id: string;
  po_number: string;
  status: PurchaseOrderStatus;
  supplier_id: string;
  supplier_name: string;
  warehouse_code: string | null;
  currency: string;
  total: string;
  balance_due: string;
  expected_at: string | null;
  due_date: string | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};
const PO_BALANCE = sql`(app.po_payable(po.status, po.total, po.received_total) - po.amount_paid - po.amount_debited)`;
const PO_COLUMNS = sql`
  po.id, po.po_number, po.status, po.supplier_id, s.name as supplier_name, w.code as warehouse_code, po.currency::text as currency,
  po.total::text as total, ${PO_BALANCE}::text as balance_due, po.expected_at::text as expected_at, po.due_date::text as due_date,
  po.created_at, po.updated_at`;
const PO_FROM = sql`
  public.purchase_orders po join public.suppliers s on s.id = po.supplier_id left join public.warehouses w on w.id = po.warehouse_id`;
const toPo = (r: PoRow): PurchaseOrderListItem => ({
  id: r.id, poNumber: r.po_number, status: r.status, supplierId: r.supplier_id, supplierName: r.supplier_name, warehouseCode: r.warehouse_code,
  currency: r.currency, total: r.total, balanceDue: r.balance_due, expectedAt: r.expected_at, dueDate: r.due_date,
  createdAt: toIso(r.created_at), updatedAt: toIso(r.updated_at),
});

export const PURCHASE_ORDER_LIST = defineList("purchase_orders", "main", {
  read: (fn) => withOrdersRead("procurement.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`select ${PO_COLUMNS} from ${PO_FROM}`,
  toDto: (r: PoRow) => toPo(r),
  binding: {
    from: PO_FROM,
    root: sql`po`,
    base: sql`po.deleted_at is null`,
    q: (like) => sql`po.po_number ilike ${like} or s.name ilike ${like}`,
    filters: {
      status: oneOf(sql`po.status`),
      supplierId: oneOfIds(sql`po.supplier_id`),
      warehouseId: oneOfIds(sql`po.warehouse_id`),
      createdDate: { at: sql`po.created_at` },
      expectedDate: { on: sql`po.expected_at` },
    },
    fields: {
      total: sql`po.total`,
      balanceDue: PO_BALANCE,
      poNumber: sql`po.po_number`,
      supplierName: sql`s.name`,
      expectedAt: { on: sql`po.expected_at` },
      dueDate: { on: sql`po.due_date` },
      createdAt: { at: sql`po.created_at` },
    },
    groups: {
      status: { key: sql`po.status` },
      supplier: { key: sql`po.supplier_id`, label: sql`s.name` },
      warehouse: { key: sql`po.warehouse_id`, label: sql`w.name` },
      currency: { key: sql`po.currency`, label: sql`po.currency::text` },
      createdDate: { at: sql`po.created_at` },
    },
    sorts: {
      createdAt: sql`po.created_at`,
      expectedAt: sql`po.expected_at`,
      dueDate: sql`po.due_date`,
      poNumber: sql`po.po_number`,
      supplierName: sql`lower(s.name)`,
      total: sql`po.total`,
    },
    tie: sql`po.id`,
    money: { amount: sql`po.total`, currency: sql`po.currency`, base: { amount: sql`po.base_total`, currency: sql`po.base_currency` } },
  },
});

export function listPurchaseOrders(filters: FilterInput<typeof purchaseOrderFiltersSchema> = {}): Promise<Page<PurchaseOrderListItem>> {
  return legacyPage(PURCHASE_ORDER_LIST, purchaseOrderFiltersSchema.parse(filters));
}

export async function getPurchaseOrder(purchaseOrderId: string): Promise<PurchaseOrderDetail | null> {
  return withOrdersRead("procurement.view", async (tx) => {
    const id = sql`${purchaseOrderId}::uuid`;
    const rows = await tx.execute<
      PoRow & {
        warehouse_id: string | null; base_currency: string | null; exchange_rate: string | null; subtotal: string; tax_total: string; shipping_total: string;
        base_total: string | null; received_total: string; amount_paid: string; amount_debited: string; notes: string | null; cancel_reason: string | null;
      }
    >(sql`
      select ${PO_COLUMNS}, po.warehouse_id, po.base_currency::text as base_currency, po.exchange_rate::text as exchange_rate, po.subtotal::text as subtotal,
        po.tax_total::text as tax_total, po.shipping_total::text as shipping_total, po.base_total::text as base_total,
        po.received_total::text as received_total, po.amount_paid::text as amount_paid, po.amount_debited::text as amount_debited, po.notes, po.cancel_reason
      from ${PO_FROM} where po.id = ${id} and po.deleted_at is null`);
    const po = rows[0];
    if (!po) return null;
    const lines = await tx.execute<{
      id: string; line_no: number; product_id: string; sku: string; name: string; supplier_sku: string | null; quantity_ordered: string; quantity_received: string;
      unit_price: string; tax_rate: string; line_subtotal: string; tax_amount: string; line_total: string; landed: string;
    }>(sql`
      select i.id, i.line_no, i.product_id, i.sku, i.name, i.supplier_sku, i.quantity_ordered::text as quantity_ordered,
        i.quantity_received::text as quantity_received, i.unit_price::text as unit_price, i.tax_rate::text as tax_rate,
        i.line_subtotal::text as line_subtotal, i.tax_amount::text as tax_amount, i.line_total::text as line_total, i.landed_unit_cost_base::text as landed
      from public.purchase_order_items i where i.purchase_order_id = ${id} order by i.line_no`);
    return {
      ...toPo(po),
      warehouseId: po.warehouse_id, baseCurrency: po.base_currency, exchangeRate: po.exchange_rate, subtotal: po.subtotal, taxTotal: po.tax_total,
      shippingTotal: po.shipping_total, baseTotal: po.base_total, receivedTotal: po.received_total, amountPaid: po.amount_paid, amountDebited: po.amount_debited, notes: po.notes,
      cancelReason: po.cancel_reason,
      lines: lines.map((l) => ({
        id: l.id, lineNo: l.line_no, productId: l.product_id, sku: l.sku, name: l.name, supplierSku: l.supplier_sku, quantityOrdered: l.quantity_ordered,
        quantityReceived: l.quantity_received, unitPrice: l.unit_price, taxRate: l.tax_rate, lineSubtotal: l.line_subtotal, taxAmount: l.tax_amount,
        lineTotal: l.line_total, landedUnitCostBase: l.landed,
      })),
      receipts: await loadReceipts(tx, id),
      payments: await loadPayments(tx, id),
    };
  });
}

async function loadReceipts(tx: DbTx, poId: SQL): Promise<PurchaseReceiptDto[]> {
  const rows = await tx.execute<{ id: string; receipt_number: string; received_at: DbTimestamp; reference: string | null; notes: string | null; lines: unknown }>(sql`
    select r.id, r.receipt_number, r.received_at, r.reference, r.notes,
      (select coalesce(jsonb_agg(jsonb_build_object('product_id', ri.product_id, 'quantity', ri.quantity::text,
                'landed_unit_cost_base', ri.landed_unit_cost_base::text, 'previous_cost', ri.previous_cost::text, 'new_cost', ri.new_cost::text) order by ri.seq), '[]'::jsonb)
       from public.purchase_receipt_items ri where ri.purchase_receipt_id = r.id) as lines
    from public.purchase_receipts r where r.purchase_order_id = ${poId} order by r.received_at desc, r.id`);
  return rows.map((r) => ({
    id: r.id, receiptNumber: r.receipt_number, receivedAt: toIso(r.received_at), reference: r.reference, notes: r.notes,
    lines: rpcDto<PurchaseReceiptDto["lines"]>(r.lines, "purchase_receipt_items"),
  }));
}

async function loadPayments(tx: DbTx, poId: SQL): Promise<PurchaseOrderDetail["payments"]> {
  const rows = await tx.execute<{
    id: string; amount: string; currency: string; exchange_rate: string; base_amount: string; method: string; reference: string | null; notes: string | null;
    paid_at: string; voided_at: DbTimestamp | null; void_reason: string | null;
  }>(sql`
    select sp.id, sp.amount::text as amount, sp.currency::text as currency, sp.exchange_rate::text as exchange_rate, sp.base_amount::text as base_amount,
      sp.method, sp.reference, sp.notes, sp.paid_at::text as paid_at, sp.voided_at, sp.void_reason
    from public.supplier_payments sp where sp.purchase_order_id = ${poId} order by sp.paid_at desc, sp.created_at desc`);
  return rows.map((p) => ({
    id: p.id, amount: p.amount, currency: p.currency, exchangeRate: p.exchange_rate, baseAmount: p.base_amount, method: p.method, reference: p.reference,
    notes: p.notes, paidAt: p.paid_at, voidedAt: toIso(p.voided_at), voidReason: p.void_reason,
  }));
}

// ---------------------------------------------------------------------------
// Receiving desk (cost-blind)
// ---------------------------------------------------------------------------
export async function listReceivableOrders(filters: z.input<typeof receivingFiltersSchema> = {}): Promise<Page<ReceivingListItem>> {
  const f = receivingFiltersSchema.parse(filters);
  return withOrdersRead("procurement.receive", async (tx) => {
    const rows = await tx.execute<{
      id: string; po_number: string; status: PurchaseOrderStatus; supplier_name: string; warehouse_id: string | null; warehouse_code: string | null;
      expected_at: string | null; line_count: number; units_ordered: string; units_received: string; total_rows: string;
    }>(sql`
      select l.id, l.po_number, l.status, l.supplier_name, l.warehouse_id, l.warehouse_code, l.expected_at::text as expected_at, l.line_count,
        l.units_ordered::text as units_ordered, l.units_received::text as units_received, l.total_rows
      from app.po_receiving_list(${f.q ?? null}, ${f.pageSize}::int, ${(f.page - 1) * f.pageSize}::int) l`);
    return toPage(rows, f, (r) => ({
      id: r.id, poNumber: r.po_number, status: r.status, supplierName: r.supplier_name, warehouseId: r.warehouse_id, warehouseCode: r.warehouse_code,
      expectedAt: r.expected_at, lineCount: r.line_count, unitsOrdered: r.units_ordered, unitsReceived: r.units_received,
    }));
  });
}

export async function getReceivingDetail(purchaseOrderId: string): Promise<ReceivingDetail | null> {
  return withOrdersRead("procurement.receive", async (tx) => {
    const rows = await tx.execute<{ r: unknown }>(sql`select app.po_receiving_detail(${purchaseOrderId}::uuid) as r`);
    return rows[0]?.r ? rpcDto<ReceivingDetail>(rows[0].r, "po_receiving_detail") : null;
  });
}

// ---------------------------------------------------------------------------
// AP, AR, valuation
// ---------------------------------------------------------------------------
type AgingRow = { currency: string; documents: number; total: string } & Record<(typeof AGING_BUCKETS)[number], string>;

/** Same bucket edges as agingBucket(). `source` exposes currency, amount, overdue (days, <= 0 = not due). */
const agingSelect = (source: SQL): SQL => sql`
  select x.currency, count(*)::int as documents, sum(x.amount)::numeric(20, 4)::text as total,
    coalesce(sum(x.amount) filter (where x.overdue <= 0), 0)::numeric(20, 4)::text as current,
    coalesce(sum(x.amount) filter (where x.overdue between 1 and 30), 0)::numeric(20, 4)::text as d1_30,
    coalesce(sum(x.amount) filter (where x.overdue between 31 and 60), 0)::numeric(20, 4)::text as d31_60,
    coalesce(sum(x.amount) filter (where x.overdue between 61 and 90), 0)::numeric(20, 4)::text as d61_90,
    coalesce(sum(x.amount) filter (where x.overdue > 90), 0)::numeric(20, 4)::text as d90_plus
  from (${source}) x group by x.currency order by x.currency`;

function toAging(rows: readonly AgingRow[]): AgingSummary[] {
  return rows.map((r) => ({
    currency: r.currency,
    documents: r.documents,
    totals: { ...(Object.fromEntries(AGING_BUCKETS.map((b) => [b, r[b]])) as Omit<AgingTotals, "total">), total: r.total },
  }));
}

const PO_OVERDUE = sql`greatest(coalesce(now()::date - po.due_date, 0), 0)`;

export async function getPayablesReport(filters: z.input<typeof supplierFiltersSchema> = {}): Promise<PayablesReport> {
  const f = supplierFiltersSchema.parse(filters);
  const open = sql`po.deleted_at is null and po.status <> 'draft' and ${PO_BALANCE} > 0`;
  return withOrdersRead("procurement.view", async (tx) => {
    const summary = await tx.execute<AgingRow>(
      agingSelect(sql`select po.currency::text as currency, ${PO_BALANCE} as amount, ${PO_OVERDUE} as overdue from public.purchase_orders po where ${open}`)
    );
    const base = await tx.execute<{ currency: string | null; total: string }>(sql`
      select (select base_currency::text from public.tenants limit 1) as currency,
        coalesce(sum(${PO_BALANCE} * po.exchange_rate), 0)::numeric(20, 4)::text as total from public.purchase_orders po where ${open}`);
    // Credit is shown on its own and never netted per order: which bill it pays is settled with the supplier.
    const credits = await tx.execute<{ supplier_id: string; supplier_name: string; currency: string; documents: number; credit: string }>(sql`
      select sr.supplier_id, s.name as supplier_name, sr.currency::text as currency, count(*)::int as documents, sum(sr.credit_amount)::numeric(20, 4)::text as credit
      from public.supplier_returns sr join public.suppliers s on s.id = sr.supplier_id
      where sr.status = 'issued' and sr.credit_amount > 0
      group by sr.supplier_id, s.name, sr.currency order by lower(s.name), sr.supplier_id, sr.currency`);
    const net = await tx.execute<{ credit: string; net: string }>(sql`
      select x.credit::numeric(20, 4)::text as credit, (${base[0]?.total ?? "0"}::numeric - x.credit)::numeric(20, 4)::text as net
      from (select coalesce(sum(sr.credit_amount * sr.exchange_rate), 0) as credit from public.supplier_returns sr
            where sr.status = 'issued' and sr.credit_amount > 0) x`);
    const rows = await tx.execute<{
      id: string; po_number: string; supplier_id: string; supplier_name: string; status: PurchaseOrderStatus; currency: string; balance: string;
      base_balance: string | null; due_date: string | null; overdue: number; total_rows: string;
    }>(sql`
      select po.id, po.po_number, po.supplier_id, s.name as supplier_name, po.status, po.currency::text as currency, ${PO_BALANCE}::text as balance,
        (${PO_BALANCE} * po.exchange_rate)::numeric(20, 4)::text as base_balance, po.due_date::text as due_date, ${PO_OVERDUE}::int as overdue,
        count(*) over () as total_rows
      from public.purchase_orders po join public.suppliers s on s.id = po.supplier_id
      where ${open} ${f.q ? sql`and (po.po_number ilike ${escapeLike(f.q)} or s.name ilike ${escapeLike(f.q)})` : sql``}
      order by po.due_date nulls last, po.id ${window(f)}`);
    return {
      baseCurrency: base[0]?.currency ?? null,
      baseTotal: base[0]?.total ?? "0.0000",
      baseCreditTotal: net[0]?.credit ?? "0.0000",
      baseNetTotal: net[0]?.net ?? "0.0000",
      summary: toAging(summary),
      supplierCredits: credits.map((c) => ({ supplierId: c.supplier_id, supplierName: c.supplier_name, currency: c.currency, documents: c.documents, credit: c.credit })),
      page: toPage(rows, f, (r): PayableRow => ({
        purchaseOrderId: r.id, poNumber: r.po_number, supplierId: r.supplier_id, supplierName: r.supplier_name, status: r.status, currency: r.currency,
        balanceDue: r.balance, baseBalanceDue: r.base_balance, dueDate: r.due_date, daysOverdue: r.overdue,
      })),
    };
  });
}

/** B2B receivables from the Phase 5A balances (v_b2b_receivables_aging). */
export async function getReceivablesReport(filters: z.input<typeof supplierFiltersSchema> = {}): Promise<ReceivablesReport> {
  const f = supplierFiltersSchema.parse(filters);
  return withOrdersRead("reconciliation.view", async (tx) => {
    const summary = await tx.execute<AgingRow>(
      agingSelect(sql`select v.currency::text as currency, v.balance_due as amount, coalesce(v.days_overdue, 0) as overdue from public.v_b2b_receivables_aging v`)
    );
    // A soft-deleted account stays listed on purpose: the money is still owed.
    const rows = await tx.execute<{
      invoice_id: string; invoice_number: string; b2b_account_id: string; account_name: string; currency: string; balance: string; due_date: string | null;
      overdue: number; total_rows: string;
    }>(sql`
      select v.invoice_id, v.invoice_number, v.b2b_account_id, a.name as account_name, v.currency::text as currency, v.balance_due::text as balance,
        v.due_date::text as due_date, coalesce(v.days_overdue, 0)::int as overdue, count(*) over () as total_rows
      from public.v_b2b_receivables_aging v join public.b2b_accounts a on a.id = v.b2b_account_id
      where true ${f.q ? sql`and (v.invoice_number ilike ${escapeLike(f.q)} or a.name ilike ${escapeLike(f.q)})` : sql``}
      order by v.due_date nulls last, v.invoice_id ${window(f)}`);
    return {
      summary: toAging(summary),
      page: toPage(rows, f, (r): ReceivableRow => ({
        invoiceId: r.invoice_id, invoiceNumber: r.invoice_number, b2bAccountId: r.b2b_account_id, accountName: r.account_name, currency: r.currency,
        balanceDue: r.balance, dueDate: r.due_date, daysOverdue: r.overdue,
      })),
    };
  });
}

/** Weighted-average and FIFO value of stock on hand. Refused in SQL as well for every other role. */
export async function getInventoryValuation(filters: z.input<typeof valuationFiltersSchema> = {}): Promise<InventoryValuation & { page: number; pageSize: number }> {
  const f = valuationFiltersSchema.parse(filters);
  return withOrdersRead("valuation.view", async (tx) => {
    const rows = await tx.execute<{ r: unknown }>(
      sql`select app.inventory_valuation(${f.q ?? null}, ${f.pageSize}::int, ${(f.page - 1) * f.pageSize}::int) as r`
    );
    return { ...rpcDto<InventoryValuation>(rows[0]?.r, "inventory_valuation"), page: f.page, pageSize: f.pageSize };
  });
}
