import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { csvCell } from "@/lib/audit/csv";
import { logAction } from "@/lib/audit/log-action";
import { can, type Permission } from "@/lib/auth/rbac";
import { NoTenantSessionError, withTenant, type DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { loadOversoldStores } from "@/lib/marketplace/store-queries";
import { parseUnits } from "@/lib/money/decimal";
import { normalizeTaxCode, regimeUsesTaxCodes } from "@/lib/tax/engine";
import { TRANSPORT_MODES, VEHICLE_TYPES } from "@/lib/tax/eway-bill";
import { loadOrderLabelView } from "@/lib/logistics/label-queries";
import { labelStatusSql } from "@/lib/logistics/label-status";
import { anyOf, flagIs, oneOf, oneOfIds, textKey } from "@/lib/search/compile";
import { defineList, requestFromParams, searchCondition, searchForAudit, searchRows, type SearchPage } from "@/lib/search/engine";
import { searchFromParams } from "@/lib/search/state";
import { isMembershipRole, type MembershipRole } from "@/types";

import {
  fromDbAddress,
  type B2bAccountDto,
  type CashRefundRegisterDto,
  type CreditNoteDto,
  type CreditNoteListItem,
  type DocumentSeriesDto,
  type EwayBillDetailsDto,
  type OrderEwayBillDto,
  type ExchangeRateDto,
  type InvoiceDetail,
  type InvoiceItemDto,
  type InvoiceListItem,
  type OrderDetail,
  type OrderItemComponentDto,
  type OrderItemDto,
  type OrderListItem,
  type PartyDto,
  type PaymentDto,
  type PosRegisterDto,
  type PosSessionDto,
  type StoreSalesDto,
  type TaxComponentDto,
  type TransportRateHint,
} from "./dto";
import { highestGoodsTax, isServiceLine } from "./pricing-core";

export class OrdersForbiddenError extends Error {
  readonly permission: Permission;

  constructor(permission: Permission) {
    super(`Missing permission: ${permission}`);
    this.permission = permission;
    this.name = "OrdersForbiddenError";
  }
}

export type OrdersReadContext = { role: MembershipRole; canViewMoney: boolean };

/**
 * Tenant transaction + DB-derived role (`app.current_role()`, from the verified session). RLS
 * restricts rows further (sales_rep: own orders / invoices; warehouse_staff: no invoices).
 */
export async function withOrdersRead<T>(
  permission: Permission,
  fn: (tx: DbTx, ctx: OrdersReadContext) => Promise<T>
): Promise<T> {
  try {
    return await withTenant(async (tx) => {
      const rows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
      const role = rows[0]?.role;
      if (!isMembershipRole(role) || !can(role, permission)) throw new OrdersForbiddenError(permission);
      return fn(tx, { role, canViewMoney: can(role, "orders.view_money") });
    });
  } catch (err) {
    if (err instanceof NoTenantSessionError) throw new OrdersForbiddenError(permission);
    throw err;
  }
}

const iso = (v: DbTimestamp | null): string | null => (v === null ? null : toIso(v));
const money = (v: string | null, visible: boolean): string | null => (visible ? v : null);

function components(value: unknown): TaxComponentDto[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => ({ code: String(c.code ?? ""), rate: String(c.rate ?? "0"), amount: String(c.amount ?? "0") }));
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
type OrderRow = {
  id: string;
  order_number: string | null;
  external_order_id: string | null;
  channel: string;
  source: string;
  status: string;
  payment_status: string;
  payment_type: string;
  customer_name: string | null;
  currency: string;
  grand_total: string | null;
  placed_at: DbTimestamp;
  sla_due_at: DbTimestamp | null;
  stock_short: boolean;
  latest_invoice_id: string | null;
  manual_store_id: string | null;
  store_name: string | null;
  store_order_ref: string | null;
  tax_to_check: boolean;
  warehouse_id: string | null;
  updated_at: DbTimestamp;
};

/** For `orders o`. RLS hides every note from warehouse staff, so it is false for them. */
const TAX_TO_CHECK = sql`exists (select 1 from public.document_tax_notes n
  where n.tenant_id = o.tenant_id and n.order_id = o.id and n.kind = 'fallback' and n.reviewed_at is null)`;

const ORDER_LIST_COLUMNS = sql`
  o.id, o.order_number, o.external_order_id, o.channel, o.source, o.status, o.payment_status,
  o.payment_type, o.customer_name, o.currency::text as currency, o.grand_total::text as grand_total,
  coalesce(o.placed_at, o.created_at) as placed_at, o.sla_due_at, o.stock_short,
  (select inv.id from public.invoices inv
    where inv.order_id = o.id and inv.deleted_at is null
    order by coalesce(inv.issued_at, inv.created_at) desc, inv.id
    limit 1) as latest_invoice_id,
  o.manual_store_id, o.store_order_ref,
  (select ms.name from public.manual_stores ms where ms.tenant_id = o.tenant_id and ms.id = o.manual_store_id) as store_name,
  ${TAX_TO_CHECK} as tax_to_check,
  o.warehouse_id, o.updated_at`;

function toOrderListItem(r: OrderRow, canViewMoney: boolean): OrderListItem {
  return {
    id: r.id,
    orderNumber: r.order_number,
    externalOrderId: r.external_order_id,
    channel: r.channel,
    store: r.manual_store_id && r.store_name && r.store_order_ref ? { id: r.manual_store_id, name: r.store_name, orderRef: r.store_order_ref } : null,
    source: r.source,
    status: r.status,
    paymentStatus: r.payment_status,
    paymentType: r.payment_type,
    customerName: r.customer_name,
    currency: r.currency.trim(),
    grandTotal: money(r.grand_total, canViewMoney),
    placedAt: toIso(r.placed_at),
    slaDueAt: iso(r.sla_due_at),
    stockShort: r.stock_short,
    latestInvoiceId: r.latest_invoice_id,
    taxToCheck: r.tax_to_check,
    warehouseId: r.warehouse_id,
    updatedAt: toIso(r.updated_at),
  };
}

const WAREHOUSE_NAME = (key: SQL) => sql`(select w.name from public.warehouses w where w.id = ${key}::uuid)`;

/** The one definition of the orders list: page, groups, saved searches and CSV all use it. */
export const ORDER_LIST = defineList("orders", "main", {
  read: (fn) => withOrdersRead("orders.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`select ${ORDER_LIST_COLUMNS} from public.orders o`,
  toDto: (r: OrderRow, role) => toOrderListItem(r, can(role, "orders.view_money")),
  binding: {
    from: sql`public.orders o`,
    root: sql`o`,
    base: sql`o.deleted_at is null`,
    q: (like) => sql`o.order_number ilike ${like} or o.external_order_id ilike ${like} or o.store_order_ref ilike ${like} or o.customer_name ilike ${like}`,
    filters: {
      status: oneOf(sql`o.status`),
      notCancelled: flagIs(sql`o.status <> 'cancelled'`),
      sla: (values) =>
        sql`o.status not in ('cancelled', 'delivered', 'return_rto') and ${anyOf(
          values.map((v) => (v === "overdue" ? sql`o.sla_due_at < now()` : sql`(o.sla_due_at > now() and o.sla_due_at <= now() + interval '4 hours')`))
        )}`,
      stockShort: flagIs(sql`o.stock_short`),
      tax: flagIs(TAX_TO_CHECK),
      orderDate: { at: sql`coalesce(o.placed_at, o.created_at)` },
      channel: oneOf(sql`o.channel`),
      store: oneOfIds(sql`o.manual_store_id`),
      paymentType: oneOf(sql`o.payment_type`),
      paymentStatus: oneOf(sql`o.payment_status`),
      warehouse: oneOfIds(sql`o.warehouse_id`),
      labelStatus: (values) => labelStatusSql(values),
    },
    fields: {
      total: sql`o.grand_total`,
      orderNumber: sql`o.order_number`,
      channelOrderId: sql`o.external_order_id`,
      storeOrderRef: sql`o.store_order_ref`,
      customerName: sql`o.customer_name`,
      orderDate: { at: sql`coalesce(o.placed_at, o.created_at)` },
      dispatchBy: { at: sql`o.sla_due_at` },
    },
    groups: {
      status: { key: sql`o.status` },
      channel: { key: sql`o.channel` },
      store: { key: sql`o.manual_store_id`, lookup: (key) => sql`(select ms.name from public.manual_stores ms where ms.id = ${key}::uuid)` },
      customer: { key: textKey(sql`o.customer_name`), label: sql`btrim(o.customer_name)` },
      paymentType: { key: sql`o.payment_type` },
      warehouse: { key: sql`o.warehouse_id`, lookup: WAREHOUSE_NAME },
      currency: { key: sql`o.currency`, label: sql`o.currency::text` },
      orderDate: { at: sql`coalesce(o.placed_at, o.created_at)` },
    },
    sorts: {
      orderDate: sql`coalesce(o.placed_at, o.created_at)`,
      dispatchBy: sql`o.sla_due_at`,
      orderNumber: sql`o.order_number`,
      customerName: sql`lower(o.customer_name)`,
      total: sql`o.grand_total`,
    },
    tie: sql`o.id`,
    money: { amount: sql`o.grand_total`, currency: sql`o.currency`, base: { amount: sql`o.base_grand_total`, currency: sql`o.base_currency` } },
  },
});

/** Filters named like the URL parameters; several values and rules are fine. Refuses what the role may not use. */
export function listOrders(f: object): Promise<SearchPage<OrderListItem>> {
  return searchRows(ORDER_LIST, requestFromParams(ORDER_LIST, f));
}

/** Per manual store, archived ones included. Row access follows RLS: a sales rep sums only their own orders. */
export async function listStoreSales(): Promise<StoreSalesDto[]> {
  return withOrdersRead("orders.view_money", async (tx) => {
    const rows = await tx.execute<{ id: string; name: string; archived: boolean; orders: number; total: string; currency: string | null }>(sql`
      select s.id, s.name, s.deleted_at is not null as archived, count(*)::int as orders,
             coalesce(sum(o.base_grand_total), 0)::text as total, max(o.base_currency)::text as currency
      from public.orders o
      join public.manual_stores s on s.tenant_id = o.tenant_id and s.id = o.manual_store_id
      where o.deleted_at is null and o.status not in ('cancelled', 'return_rto')
      group by s.id, s.name, s.deleted_at
      order by sum(o.base_grand_total) desc nulls last, lower(s.name)`);
    return rows.map((r) => ({ storeId: r.id, name: r.name, archived: r.archived, orders: r.orders, total: r.total, currency: r.currency?.trim() ?? null }));
  });
}

export const ORDER_EXPORT_ROW_CAP = 10_000;

/** The filtered orders as formula-safe CSV; the read and its export.csv log share one transaction. */
export async function exportOrdersCsv(f: object): Promise<{ csv: string; rowCount: number; truncated: boolean }> {
  return withOrdersRead("orders.export", async (tx, ctx) => {
    const { state, where } = await searchCondition(tx, ORDER_LIST, searchFromParams("orders", "main", f), ctx.role);
    const rows = await tx.execute<
      OrderRow & { placed_local: string; subtotal: string; tax_total: string; base_currency: string | null; base_grand_total: string | null }
    >(sql`
      select ${ORDER_LIST_COLUMNS}, o.subtotal::text as subtotal, o.tax_total::text as tax_total,
             o.base_currency::text as base_currency, o.base_grand_total::text as base_grand_total,
             to_char(coalesce(o.placed_at, o.created_at) at time zone
               coalesce((select t.timezone from public.tenants t where t.id = o.tenant_id), 'UTC'), 'YYYY-MM-DD HH24:MI') as placed_local
      from public.orders o
      where ${where}
      order by coalesce(o.placed_at, o.created_at) desc, o.id
      limit ${ORDER_EXPORT_ROW_CAP + 1}`);
    const truncated = rows.length > ORDER_EXPORT_ROW_CAP;
    const kept = truncated ? rows.slice(0, ORDER_EXPORT_ROW_CAP) : rows;
    const m = ctx.canViewMoney;
    const lines = [
      [
        "order_number", "placed_at", "sold_on", "website_order_number", "channel", "channel_order_id", "status", "payment_type",
        "payment_status", "customer_name", ...(m ? ["currency", "subtotal", "tax_total", "grand_total", "base_currency", "base_grand_total"] : []),
      ].join(","),
      ...kept.map((r) =>
        [
          r.order_number, r.placed_local, r.store_name, r.store_order_ref, r.channel, r.external_order_id, r.status, r.payment_type,
          r.payment_status, r.customer_name,
          ...(m ? [r.currency.trim(), r.subtotal, r.tax_total, r.grand_total, r.base_currency?.trim() ?? null, r.base_grand_total] : []),
        ]
          .map((v) => csvCell(v ?? ""))
          .join(",")
      ),
    ];
    await logAction(tx, {
      action: AUDIT_ACTIONS.exportCsv,
      entityType: "order",
      summary: truncated ? `Exported orders CSV (truncated at ${ORDER_EXPORT_ROW_CAP} rows)` : "Exported orders CSV",
      metadata: {
        export: "orders",
        row_count: kept.length,
        row_cap: ORDER_EXPORT_ROW_CAP,
        truncated,
        filters: searchForAudit(state),
      },
    });
    return { csv: lines.join("\r\n") + "\r\n", rowCount: kept.length, truncated };
  });
}

type OrderDetailRow = OrderRow & {
  warehouse_id: string | null;
  b2b_account_id: string | null;
  channel_connection_id: string | null;
  shipping_mode: OrderDetail["shippingMode"];
  customer_phone: string | null;
  customer_email: string | null;
  customer_tax_id: string | null;
  billing_address: unknown;
  shipping_address: unknown;
  place_of_supply: string | null;
  tax_profile_id: string | null;
  tax_regime: string | null;
  prices_include_tax: boolean | null;
  subtotal: string | null;
  tax_total: string | null;
  discount_total: string | null;
  rounding_adjustment: string | null;
  base_currency: string | null;
  exchange_rate: string | null;
  base_grand_total: string | null;
  carrier: string | null;
  tracking_number: string | null;
  external_status: string | null;
  cancel_reason: string | null;
  notes: string | null;
  confirmed_at: DbTimestamp | null;
  packed_at: DbTimestamp | null;
  shipped_at: DbTimestamp | null;
  delivered_at: DbTimestamp | null;
  cancelled_at: DbTimestamp | null;
  returned_at: DbTimestamp | null;
};

type OrderItemRow = {
  id: string;
  line_no: number;
  product_id: string | null;
  sku: string | null;
  name: string;
  hsn_sac: string | null;
  uom: string;
  quantity: string;
  reserved_qty: string;
  fulfilled_qty: string;
  returned_qty: string;
  unit_price: string;
  discount: string;
  taxable_value: string;
  tax_rate: string;
  tax_amount: string;
  line_total: string;
  tax_components: unknown;
  tax_code: string | null;
  item_kind: string | null;
  is_transport_service: boolean;
  service_tax_mode: string | null;
};

/** The first service taxed like the goods whose saved rate is no longer theirs. A rate someone chose on purpose is not stale. */
function staleServiceRate(
  regime: string | null,
  items: readonly OrderItemRow[],
  notes: ReadonlyMap<number, { kind: string; tax_code: string; rate_used: string }>
): TransportRateHint | null {
  if (!regime || !regimeUsesTaxCodes(regime)) return null;
  const goods = highestGoodsTax(items.map((i) => ({ service: isServiceLine(i.item_kind, i.hsn_sac), rate: i.tax_rate, code: i.tax_code })));
  if (!goods) return null;
  const same = (a: string, b: string) => parseUnits(a) === parseUnits(b);
  for (const i of items) {
    if (i.item_kind !== "service" || i.service_tax_mode !== "same_as_goods" || same(i.tax_rate, goods.rate)) continue;
    const note = notes.get(i.line_no);
    const chosen = note?.kind === "override" && same(note.rate_used, i.tax_rate) && normalizeTaxCode(note.tax_code) === normalizeTaxCode(i.tax_code ?? "");
    if (!chosen) return { lineNo: i.line_no, savedRate: i.tax_rate, goodsRate: goods.rate, goodsTaxCode: goods.code };
  }
  return null;
}

/** Order with lines. Read inside an existing tenant transaction (documents / exports reuse it). */
export async function loadOrderDetail(tx: DbTx, orderId: string, ctx: OrdersReadContext): Promise<OrderDetail | null> {
  const rows = await tx.execute<OrderDetailRow>(sql`
    select ${ORDER_LIST_COLUMNS}, o.warehouse_id, o.b2b_account_id, o.channel_connection_id, o.shipping_mode, o.customer_phone,
      o.customer_email, o.customer_tax_id, o.billing_address, o.shipping_address, o.place_of_supply,
      o.tax_profile_id, o.tax_regime, o.prices_include_tax, o.subtotal::text as subtotal, o.tax_total::text as tax_total,
      o.discount_total::text as discount_total, o.rounding_adjustment::text as rounding_adjustment,
      o.base_currency::text as base_currency, o.exchange_rate::text as exchange_rate,
      o.base_grand_total::text as base_grand_total, o.carrier, o.tracking_number, o.external_status,
      o.cancel_reason, o.notes, o.confirmed_at, o.packed_at, o.shipped_at, o.delivered_at, o.cancelled_at,
      o.returned_at
    from public.orders o
    where o.id = ${orderId}::uuid and o.deleted_at is null
  `);
  const r = rows[0];
  if (!r) return null;
  const items = await tx.execute<OrderItemRow>(sql`
    select oi.id, oi.line_no, oi.product_id, oi.sku, oi.name, oi.hsn_sac, oi.uom, oi.quantity::text as quantity,
      p.item_kind, coalesce(p.is_transport_service, false) as is_transport_service, p.service_tax_mode,
      reserved_qty::text as reserved_qty, fulfilled_qty::text as fulfilled_qty, returned_qty::text as returned_qty,
      unit_price::text as unit_price, discount::text as discount, taxable_value::text as taxable_value,
      tax_rate::text as tax_rate, tax_amount::text as tax_amount, line_total::text as line_total, tax_components, oi.tax_code
    from public.order_items oi left join public.products p on p.tenant_id = oi.tenant_id and p.id = oi.product_id
    where oi.order_id = ${orderId}::uuid order by oi.line_no
  `);
  const m = ctx.canViewMoney;
  const notes = m
    ? await tx.execute<{ id: string; line_no: number; kind: "fallback" | "override"; reason: string | null; tax_code: string; rate_used: string; reviewed_at: DbTimestamp | null }>(sql`
        select id, line_no, kind, reason, tax_code, rate_used::text as rate_used, reviewed_at from public.document_tax_notes
        where order_id = ${orderId}::uuid order by created_at, id
      `)
    : [];
  // Ordered oldest first, so the newest note of a line wins.
  // Transport can be set back to "Same as goods", or removed and its number used again: an override that is not what the line
  // is charged now says nothing about it.
  const saved = new Map(items.map((i) => [i.line_no, i]));
  const current = (n: (typeof notes)[number]) => {
    const line = saved.get(n.line_no);
    return n.kind === "fallback" || (!!line && normalizeTaxCode(line.tax_code ?? "") === normalizeTaxCode(n.tax_code) && Number(line.tax_rate) === Number(n.rate_used));
  };
  const noteByLine = new Map(notes.filter(current).map((n) => [n.line_no, n]));
  const componentRows = await tx.execute<{
    id: string;
    order_item_id: string;
    component_product_id: string;
    sku: string;
    name: string;
    uom: string;
    qty_per_bundle: string;
    total_component_qty: string;
    returned_qty: string;
  }>(sql`
    select id, order_item_id, component_product_id, sku, name, uom, qty_per_bundle::text as qty_per_bundle,
      total_component_qty::text as total_component_qty, returned_qty::text as returned_qty
    from public.order_item_components where order_id = ${orderId}::uuid order by order_item_id, sku
  `);
  const componentsByItem = new Map<string, OrderItemComponentDto[]>();
  for (const c of componentRows) {
    const list = componentsByItem.get(c.order_item_id) ?? [];
    list.push({
      id: c.id,
      productId: c.component_product_id,
      sku: c.sku,
      name: c.name,
      uom: c.uom,
      qtyPerBundle: c.qty_per_bundle,
      totalQty: c.total_component_qty,
      returnedQty: c.returned_qty,
    });
    componentsByItem.set(c.order_item_id, list);
  }
  const invoices = can(ctx.role, "invoices.view")
    ? await queryInvoices(tx, [sql`i.order_id = ${orderId}::uuid`], 50, 0)
    : [];
  // Same rules as app.rpc_order_tax_override, which decides.
  const invoiced = invoices.some(
    (i) => i.source === "erp" && i.status !== "void" && ["tax_invoice", "delivery_challan"].includes(i.invoiceType)
  );
  const shipped = await tx.execute<{ booked: boolean }>(sql`
    select exists (select 1 from public.shipments where order_id = ${orderId}::uuid and status not in ('cancelled', 'failed')) as booked`);
  const fixed = ["marketplace", "pos"].includes(r.source) || ["cancelled", "return_rto"].includes(r.status);
  return {
    ...toOrderListItem(r, m),
    oversoldStores: [],
    warehouseId: r.warehouse_id,
    b2bAccountId: r.b2b_account_id,
    channelConnectionId: r.channel_connection_id,
    shippingMode: r.shipping_mode,
    customerPhone: r.customer_phone,
    customerEmail: r.customer_email,
    customerTaxId: r.customer_tax_id,
    billingAddress: fromDbAddress(r.billing_address),
    shippingAddress: fromDbAddress(r.shipping_address),
    placeOfSupply: r.place_of_supply,
    taxProfileId: r.tax_profile_id,
    taxState: invoiced ? "invoiced" : fixed ? "fixed" : shipped[0]?.booked ? "shipped" : "editable",
    uncheckedTaxNoteIds: notes.filter((n) => n.kind === "fallback" && n.reviewed_at === null).map((n) => n.id),
    transportRateHint: m ? staleServiceRate(r.tax_regime, items, noteByLine) : null,
    taxRegime: r.tax_regime,
    pricesIncludeTax: r.prices_include_tax === true,
    subtotal: money(r.subtotal, m),
    taxTotal: money(r.tax_total, m),
    discountTotal: money(r.discount_total, m),
    roundingAdjustment: money(r.rounding_adjustment, m),
    baseCurrency: r.base_currency?.trim() ?? null,
    exchangeRate: money(r.exchange_rate, m),
    baseGrandTotal: money(r.base_grand_total, m),
    carrier: r.carrier,
    trackingNumber: r.tracking_number,
    externalStatus: r.external_status,
    cancelReason: r.cancel_reason,
    notes: r.notes,
    confirmedAt: iso(r.confirmed_at),
    packedAt: iso(r.packed_at),
    shippedAt: iso(r.shipped_at),
    deliveredAt: iso(r.delivered_at),
    cancelledAt: iso(r.cancelled_at),
    returnedAt: iso(r.returned_at),
    items: items.map((i): OrderItemDto => {
      const note = noteByLine.get(i.line_no);
      return {
        id: i.id,
        lineNo: i.line_no,
        productId: i.product_id,
        itemKind: i.item_kind,
        isTransportService: i.is_transport_service,
        serviceTaxMode: i.service_tax_mode,
        sku: i.sku,
        name: i.name,
        hsnSac: i.hsn_sac,
        uom: i.uom,
        quantity: i.quantity,
        reservedQty: i.reserved_qty,
        fulfilledQty: i.fulfilled_qty,
        returnedQty: i.returned_qty,
        unitPrice: money(i.unit_price, m),
        discount: money(i.discount, m),
        taxableValue: money(i.taxable_value, m),
        taxRate: money(i.tax_rate, m),
        taxAmount: money(i.tax_amount, m),
        lineTotal: money(i.line_total, m),
        taxComponents: m ? components(i.tax_components) : null,
        taxCode: money(i.tax_code, m),
        taxNote: note ? { kind: note.kind, reason: note.reason, checkedAt: iso(note.reviewed_at) } : null,
        components: componentsByItem.get(i.id) ?? [],
      };
    }),
    invoices,
    canViewMoney: m,
    label: can(ctx.role, "logistics.dispatch") ? await loadOrderLabelView(tx, orderId) : null,
  };
}

export async function getOrder(orderId: string): Promise<OrderDetail | null> {
  return withOrdersRead("orders.view", async (tx, ctx) => {
    const order = await loadOrderDetail(tx, orderId, ctx);
    // Stock leaves "available" on confirmation, so that is when a hand-listed site can show too many.
    if (order && ["confirmed", "packed", "shipped"].includes(order.status)) order.oversoldStores = await loadOversoldStores(tx, orderId);
    return order;
  });
}

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------
type InvoiceRow = {
  id: string;
  invoice_number: string;
  invoice_type: string;
  status: string;
  source: string;
  channel: string | null;
  order_id: string | null;
  buyer_name: string | null;
  currency: string;
  grand_total: string;
  amount_paid: string;
  amount_credited: string;
  amount_refunded: string;
  balance_due: string;
  due_date: string | null;
  issued_at: DbTimestamp | null;
  has_pdf: boolean;
  updated_at: DbTimestamp;
};

const INVOICE_LIST_COLUMNS = sql`
  i.id, i.invoice_number, i.invoice_type, i.status, i.source, i.channel, i.order_id,
  i.buyer->>'name' as buyer_name, i.currency::text as currency, i.grand_total::text as grand_total,
  i.amount_paid::text as amount_paid, i.amount_credited::text as amount_credited, i.amount_refunded::text as amount_refunded,
  i.balance_due::text as balance_due, i.due_date::text as due_date, i.issued_at,
  (i.pdf_storage_path is not null) as has_pdf, i.updated_at`;

function toInvoiceListItem(r: InvoiceRow): InvoiceListItem {
  return {
    id: r.id,
    invoiceNumber: r.invoice_number,
    invoiceType: r.invoice_type,
    status: r.status,
    source: r.source,
    channel: r.channel,
    orderId: r.order_id,
    buyerName: r.buyer_name,
    currency: r.currency.trim(),
    grandTotal: r.grand_total,
    amountPaid: r.amount_paid,
    amountCredited: r.amount_credited,
    amountRefunded: r.amount_refunded,
    balanceDue: r.balance_due,
    dueDate: r.due_date,
    issuedAt: iso(r.issued_at),
    hasPdf: r.has_pdf,
    updatedAt: toIso(r.updated_at),
  };
}

async function queryInvoices(tx: DbTx, conds: SQL[], limit: number, offset: number): Promise<InvoiceListItem[]> {
  const where = sql.join([sql`i.deleted_at is null`, ...conds], sql` and `);
  const rows = await tx.execute<InvoiceRow>(sql`
    select ${INVOICE_LIST_COLUMNS} from public.invoices i
    where ${where}
    order by coalesce(i.issued_at, i.created_at) desc, i.id
    limit ${limit} offset ${offset}
  `);
  return rows.map(toInvoiceListItem);
}

export type InvoiceListFilters = {
  status?: string;
  source?: "erp" | "marketplace";
  from?: string;
  to?: string;
  q?: string;
  b2bAccountId?: string;
  /** Due date has passed and a balance remains. */
  overdue?: boolean;
  page: number;
  pageSize: number;
};

const ISSUED = sql`coalesce(i.issued_at, i.created_at)`;

export const INVOICE_LIST = defineList("invoices", "main", {
  read: (fn) => withOrdersRead("invoices.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`select ${INVOICE_LIST_COLUMNS} from public.invoices i`,
  toDto: (r: InvoiceRow) => toInvoiceListItem(r),
  binding: {
    from: sql`public.invoices i`,
    root: sql`i`,
    base: sql`i.deleted_at is null`,
    q: (like) => sql`i.invoice_number ilike ${like} or i.buyer->>'name' ilike ${like}`,
    filters: {
      status: oneOf(sql`i.status`),
      source: oneOf(sql`i.source`),
      invoiceType: oneOf(sql`i.invoice_type`),
      overdue: flagIs(sql`i.due_date < current_date and i.balance_due > 0 and i.status not in ('void', 'paid')`),
      channel: oneOf(sql`i.channel`),
      b2bAccountId: oneOfIds(sql`i.b2b_account_id`),
      issuedDate: { at: ISSUED },
    },
    fields: {
      total: sql`i.grand_total`,
      balanceDue: sql`i.balance_due`,
      invoiceNumber: sql`i.invoice_number`,
      buyerName: sql`(i.buyer->>'name')`,
      dueDate: { on: sql`i.due_date` },
      issuedAt: { at: ISSUED },
    },
    groups: {
      status: { key: sql`i.status` },
      source: { key: sql`i.source` },
      invoiceType: { key: sql`i.invoice_type` },
      channel: { key: sql`i.channel` },
      buyer: { key: textKey(sql`i.buyer->>'name'`), label: sql`btrim(i.buyer->>'name')` },
      currency: { key: sql`i.currency`, label: sql`i.currency::text` },
      issuedDate: { at: ISSUED },
    },
    sorts: {
      issuedAt: ISSUED,
      dueDate: sql`i.due_date`,
      invoiceNumber: sql`i.invoice_number`,
      buyerName: sql`lower(i.buyer->>'name')`,
      total: sql`i.grand_total`,
      balanceDue: sql`i.balance_due`,
    },
    tie: sql`i.id`,
    money: { amount: sql`i.grand_total`, currency: sql`i.currency`, base: { amount: sql`i.base_grand_total`, currency: sql`i.base_currency` } },
  },
});

/**
 * The invoice filters and rules in the parameters of an accounting or PDF export, or null when there are only dates (and the source
 * of the PDF export): the whole period with its credit notes, as before the search panel.
 * The dates are always `from` and `to`, which name the file and have a longest range.
 */
export async function invoiceExportFilter(tx: DbTx, role: MembershipRole, params: object, periodOnly: readonly string[]): Promise<{ where: SQL; audit: Record<string, unknown> } | null> {
  const { state, where } = await searchCondition(tx, INVOICE_LIST, searchFromParams("invoices", "main", { ...params, issuedDate: undefined }), role);
  if (!state.q && !state.rules.length && Object.keys(state.filters).every((key) => periodOnly.includes(key))) return null;
  return { where, audit: searchForAudit(state) };
}

/** For links from before the search panel: a filter value the list does not know is left out, as it always was. */
export function listInvoices(f: InvoiceListFilters): Promise<SearchPage<InvoiceListItem>> {
  return searchRows(INVOICE_LIST, requestFromParams(INVOICE_LIST, { ...f, q: f.q?.slice(0, 200) }, { lenient: true }));
}

type InvoiceDetailRow = InvoiceRow & {
  pos_register_id: string | null;
  owed_to_buyer: string;
  b2b_account_id: string | null;
  buyer: unknown;
  seller: unknown;
  place_of_supply: string | null;
  supply_type: string | null;
  reverse_charge: boolean;
  tax_regime: string | null;
  prices_include_tax: boolean | null;
  subtotal: string;
  tax_total: string;
  discount_total: string;
  rounding_adjustment: string;
  base_currency: string | null;
  exchange_rate: string | null;
  base_grand_total: string | null;
  tax_breakdown: unknown;
  irn: string | null;
  eway_bill_no: string | null;
  eway: unknown;
  tax_lines_status: "none" | "verified" | "rejected" | null;
  tax_lines_error: string | null;
  credit_terms: string | null;
  notes: string | null;
  void_reason: string | null;
  voided_at: DbTimestamp | null;
};

/** Stored buyer / seller snapshot -> DTO. */
export function party(value: unknown): PartyDto {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof v[k] === "string" && (v[k] as string).trim() ? (v[k] as string) : null);
  return {
    name: s("name"),
    legalName: s("legal_name"),
    taxId: s("tax_id"),
    email: s("email"),
    phone: s("phone"),
    countryCode: s("country_code"),
    eori: s("eori"),
    homeRegion: s("home_region"),
    footer: s("footer"),
    supportEmail: s("support_email"),
    supportPhone: s("support_phone"),
    // Sellers: the registered address; invoices issued before it was captured fall back to the ship-from address.
    address: fromDbAddress(v.billing_address ?? v.address ?? v.ship_from_address),
  };
}

/** app.eway_details_json -> DTO. */
export function ewayDetails(value: unknown): EwayBillDetailsDto {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof v[k] === "string" ? (v[k] as string) : null);
  return {
    transportMode: TRANSPORT_MODES.find((m) => m === v.transport_mode) ?? null,
    distanceKm: typeof v.distance_km === "number" ? v.distance_km : null,
    vehicleNumber: s("vehicle_number"),
    vehicleType: VEHICLE_TYPES.find((m) => m === v.vehicle_type) ?? null,
    transporterId: s("transporter_id"),
    transporterName: s("transporter_name"),
    transporterDocNo: s("transporter_doc_no"),
    transporterDocDate: s("transporter_doc_date"),
    ewayBillNo: s("eway_bill_no"),
    ewayBillGeneratedAt: s("eway_bill_generated_at"),
  };
}

/** Live invoices / challans of one order with their transport details, for whoever dispatches it (India only). */
export async function listOrderEwayBills(orderId: string): Promise<OrderEwayBillDto[]> {
  return withOrdersRead("invoices.eway", async (tx) => {
    const country = await tx.execute<{ country_code: string }>(sql`select country_code from public.tenants where id = app.current_tenant_id()`);
    if (country[0]?.country_code !== "IN") return [];
    const rows = await tx.execute<{
      invoice_id: string;
      invoice_number: string;
      invoice_type: OrderEwayBillDto["invoiceType"];
      need: OrderEwayBillDto["need"];
      details: unknown;
    }>(sql`select * from app.rpc_order_eway_bills(${orderId}::uuid)`);
    return rows.map((r) => ({
      invoiceId: r.invoice_id,
      invoiceNumber: r.invoice_number,
      invoiceType: r.invoice_type,
      need: r.need,
      details: ewayDetails(r.details),
    }));
  });
}

function breakdown(value: unknown): InvoiceDetail["taxBreakdown"] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => ({
      code: String(c.code ?? ""),
      rate: String(c.rate ?? "0"),
      taxable_value: String(c.taxable_value ?? "0"),
      amount: String(c.amount ?? "0"),
    }));
}

/** Full invoice (lines, payments, credit notes). Used by detail views, PDFs and exports. */
export async function loadInvoiceDetail(tx: DbTx, invoiceId: string): Promise<InvoiceDetail | null> {
  const rows = await tx.execute<InvoiceDetailRow>(sql`
    select ${INVOICE_LIST_COLUMNS}, i.b2b_account_id,
      (select ps.register_id from public.pos_sessions ps where ps.tenant_id = i.tenant_id and ps.id = i.pos_session_id) as pos_register_id,
      greatest(i.amount_paid - i.amount_refunded + i.amount_credited - i.grand_total, 0)::text as owed_to_buyer, i.buyer, i.seller, i.place_of_supply, i.supply_type,
      i.reverse_charge, i.tax_regime, i.prices_include_tax, i.subtotal::text as subtotal,
      i.tax_total::text as tax_total, i.discount_total::text as discount_total,
      i.rounding_adjustment::text as rounding_adjustment, i.base_currency::text as base_currency,
      i.exchange_rate::text as exchange_rate, i.base_grand_total::text as base_grand_total, i.tax_breakdown,
      i.irn, i.eway_bill_no, i.tax_lines_status, i.tax_lines_error,
      jsonb_build_object('transport_mode', i.transport_mode, 'distance_km', i.distance_km, 'vehicle_number', i.vehicle_number,
        'vehicle_type', i.vehicle_type, 'transporter_id', i.transporter_id, 'transporter_name', i.transporter_name,
        'transporter_doc_no', i.transporter_doc_no, 'transporter_doc_date', i.transporter_doc_date,
        'eway_bill_no', i.eway_bill_no, 'eway_bill_generated_at', i.eway_bill_generated_at) as eway, i.credit_terms, i.notes, i.void_reason, i.voided_at
    from public.invoices i
    where i.id = ${invoiceId}::uuid and i.deleted_at is null
  `);
  const r = rows[0];
  if (!r) return null;
  const items = await tx.execute<{
    id: string;
    line_no: number;
    product_id: string | null;
    sku: string | null;
    description: string;
    hsn_sac: string | null;
    uom: string | null;
    quantity: string;
    credited_qty: string;
    unit_price: string;
    discount: string;
    taxable_value: string;
    tax_rate: string;
    tax_amount: string;
    line_total: string;
    tax_components: unknown;
    tax_code: string | null;
  }>(sql`
    select id, line_no, product_id, sku, description, hsn_sac, uom, quantity::text as quantity,
      credited_qty::text as credited_qty, unit_price::text as unit_price, discount::text as discount,
      taxable_value::text as taxable_value, tax_rate::text as tax_rate, tax_amount::text as tax_amount,
      line_total::text as line_total, tax_components, tax_code
    from public.invoice_items where invoice_id = ${invoiceId}::uuid order by line_no
  `);
  const payments = await tx.execute<{
    id: string;
    receipt_number: string | null;
    method: string;
    amount: string;
    currency: string;
    reference: string | null;
    tendered_amount: string | null;
    change_amount: string | null;
    status: string;
    received_at: DbTimestamp;
  }>(sql`
    select id, receipt_number, method, amount::text as amount, currency::text as currency, reference,
      tendered_amount::text as tendered_amount, change_amount::text as change_amount, status,
      coalesce(received_at, created_at) as received_at
    from public.payments where invoice_id = ${invoiceId}::uuid order by created_at
  `);
  const credits = await listCreditNotes(tx, [sql`c.invoice_id = ${invoiceId}::uuid`]);
  return {
    ...toInvoiceListItem(r),
    b2bAccountId: r.b2b_account_id,
    posRegisterId: r.pos_register_id,
    owedToBuyer: r.owed_to_buyer,
    buyer: party(r.buyer),
    seller: party(r.seller),
    placeOfSupply: r.place_of_supply,
    supplyType: r.supply_type,
    reverseCharge: r.reverse_charge,
    taxRegime: r.tax_regime,
    pricesIncludeTax: r.prices_include_tax === true,
    subtotal: r.subtotal,
    taxTotal: r.tax_total,
    discountTotal: r.discount_total,
    roundingAdjustment: r.rounding_adjustment,
    baseCurrency: r.base_currency?.trim() ?? null,
    exchangeRate: r.exchange_rate,
    baseGrandTotal: r.base_grand_total,
    taxBreakdown: breakdown(r.tax_breakdown),
    irn: r.irn,
    ewayBillNo: r.eway_bill_no,
    eway: ewayDetails(r.eway),
    taxLinesStatus: r.tax_lines_status,
    taxLinesError: r.tax_lines_error,
    creditTerms: r.credit_terms,
    notes: r.notes,
    voidReason: r.void_reason,
    voidedAt: iso(r.voided_at),
    items: items.map(
      (i): InvoiceItemDto => ({
        id: i.id,
        lineNo: i.line_no,
        productId: i.product_id,
        sku: i.sku,
        description: i.description,
        hsnSac: i.hsn_sac,
        uom: i.uom,
        quantity: i.quantity,
        creditedQty: i.credited_qty,
        unitPrice: i.unit_price,
        discount: i.discount,
        taxableValue: i.taxable_value,
        taxRate: i.tax_rate,
        taxAmount: i.tax_amount,
        lineTotal: i.line_total,
        taxComponents: components(i.tax_components),
        taxCode: i.tax_code,
      })
    ),
    payments: payments.map(
      (p): PaymentDto => ({
        id: p.id,
        receiptNumber: p.receipt_number,
        method: p.method,
        amount: p.amount,
        currency: p.currency.trim(),
        reference: p.reference,
        tenderedAmount: p.tendered_amount,
        changeAmount: p.change_amount,
        status: p.status,
        receivedAt: toIso(p.received_at),
      })
    ),
    creditNotes: credits,
  };
}

export async function getInvoice(invoiceId: string): Promise<InvoiceDetail | null> {
  return withOrdersRead("invoices.view", (tx) => loadInvoiceDetail(tx, invoiceId));
}

export async function listCreditNotes(tx: DbTx, conds: SQL[], limit = 200): Promise<CreditNoteDto[]> {
  const where = conds.length ? sql.join(conds, sql` and `) : sql`true`;
  const rows = await tx.execute<{
    id: string;
    credit_number: string;
    invoice_id: string;
    status: string;
    source: string;
    currency: string;
    subtotal: string;
    tax_total: string;
    amount: string;
    reason: string | null;
    restocked: boolean;
    issued_at: DbTimestamp | null;
    has_pdf: boolean;
  }>(sql`
    select c.id, c.credit_number, c.invoice_id, c.status, c.source, c.currency::text as currency,
      c.subtotal::text as subtotal, c.tax_total::text as tax_total, c.amount::text as amount, c.reason,
      c.restocked, coalesce(c.issued_at, c.created_at) as issued_at, (c.pdf_storage_path is not null) as has_pdf
    from public.credit_notes c where ${where}
    order by coalesce(c.issued_at, c.created_at) desc, c.id limit ${limit}
  `);
  return rows.map((c) => ({
    id: c.id,
    creditNumber: c.credit_number,
    invoiceId: c.invoice_id,
    status: c.status,
    source: c.source,
    currency: c.currency.trim(),
    subtotal: c.subtotal,
    taxTotal: c.tax_total,
    amount: c.amount,
    reason: c.reason,
    restocked: c.restocked,
    issuedAt: iso(c.issued_at),
    hasPdf: c.has_pdf,
  }));
}

export async function listCreditNoteRegister(f: {
  q?: string;
  page: number;
  pageSize: number;
}): Promise<{ rows: CreditNoteListItem[]; total: number; page: number; pageSize: number }> {
  return withOrdersRead("invoices.view", async (tx) => {
    const conds: SQL[] = [sql`i.deleted_at is null`];
    const q = f.q?.trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      conds.push(sql`(c.credit_number ilike ${like} or i.invoice_number ilike ${like} or i.buyer->>'name' ilike ${like})`);
    }
    const where = sql.join(conds, sql` and `);
    const pageSize = Math.min(Math.max(f.pageSize, 1), 100);
    const page = Math.max(f.page, 1);
    const rows = await tx.execute<{
      id: string;
      credit_number: string;
      invoice_id: string;
      invoice_number: string;
      buyer_name: string | null;
      status: string;
      source: string;
      currency: string;
      subtotal: string;
      tax_total: string;
      amount: string;
      reason: string | null;
      restocked: boolean;
      issued_at: DbTimestamp | null;
      has_pdf: boolean;
    }>(sql`
      select c.id, c.credit_number, c.invoice_id, i.invoice_number, i.buyer->>'name' as buyer_name,
        c.status, c.source, c.currency::text as currency, c.subtotal::text as subtotal,
        c.tax_total::text as tax_total, c.amount::text as amount, c.reason, c.restocked,
        coalesce(c.issued_at, c.created_at) as issued_at, (c.pdf_storage_path is not null) as has_pdf
      from public.credit_notes c
      join public.invoices i on i.id = c.invoice_id
      where ${where}
      order by coalesce(c.issued_at, c.created_at) desc, c.id
      limit ${pageSize} offset ${(page - 1) * pageSize}
    `);
    const total = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from public.credit_notes c
      join public.invoices i on i.id = c.invoice_id
      where ${where}
    `);
    return {
      rows: rows.map((c) => ({
        id: c.id,
        creditNumber: c.credit_number,
        invoiceId: c.invoice_id,
        invoiceNumber: c.invoice_number,
        buyerName: c.buyer_name,
        status: c.status,
        source: c.source,
        currency: c.currency.trim(),
        subtotal: c.subtotal,
        taxTotal: c.tax_total,
        amount: c.amount,
        reason: c.reason,
        restocked: c.restocked,
        issuedAt: iso(c.issued_at),
        hasPdf: c.has_pdf,
      })),
      total: total[0]?.n ?? 0,
      page,
      pageSize,
    };
  });
}

// ---------------------------------------------------------------------------
// B2B accounts
// ---------------------------------------------------------------------------
type B2bRow = {
  id: string;
  name: string;
  legal_name: string | null;
  tax_id: string | null;
  tax_id_type: string | null;
  email: string | null;
  phone: string | null;
  billing_address: unknown;
  shipping_address: unknown;
  country_code: string | null;
  place_of_supply: string | null;
  currency: string | null;
  credit_limit: string | null;
  credit_terms: string;
  credit_terms_days: number;
  credit_hold: boolean;
  wholesale_tier: string | null;
  tax_exempt: boolean;
  notes: string | null;
  outstanding: string;
  credit_warning: boolean;
  price_list_id: string | null;
  assigned_user_id: string | null;
  updated_at: DbTimestamp;
};

const B2B_FROM = sql`
  public.b2b_accounts a
  -- Same formula as app.b2b_outstanding (base currency); RLS limits sales_rep to invoices they raised.
  cross join lateral (
    select coalesce(sum(round(i.balance_due * coalesce(i.exchange_rate, 1), 4)), 0) as outstanding
    from public.invoices i
    where i.b2b_account_id = a.id and i.deleted_at is null and i.source = 'erp'
      and i.invoice_type = 'tax_invoice' and i.status in ('issued', 'partially_paid')
  ) o`;
const B2B_SELECT = sql`
  select a.id, a.name, a.legal_name, a.tax_id, a.tax_id_type, a.email, a.phone, a.billing_address,
    a.shipping_address, a.country_code::text as country_code, a.place_of_supply, a.currency::text as currency,
    a.credit_limit::text as credit_limit, a.credit_terms, a.credit_terms_days, a.credit_hold, a.wholesale_tier,
    a.tax_exempt, a.notes, o.outstanding::text as outstanding,
    (a.credit_limit is not null and o.outstanding >= a.credit_limit * 0.8) as credit_warning, a.price_list_id, a.assigned_user_id,
    a.updated_at
  from ${B2B_FROM}`;

const toB2bAccount = (a: B2bRow): B2bAccountDto => ({
  id: a.id,
  name: a.name,
  legalName: a.legal_name,
  taxId: a.tax_id,
  taxIdType: a.tax_id_type,
  email: a.email,
  phone: a.phone,
  billingAddress: fromDbAddress(a.billing_address),
  shippingAddress: fromDbAddress(a.shipping_address),
  countryCode: a.country_code?.trim() ?? null,
  placeOfSupply: a.place_of_supply,
  currency: a.currency?.trim() ?? null,
  creditLimit: a.credit_limit,
  creditTerms: a.credit_terms,
  creditTermsDays: a.credit_terms_days,
  creditHold: a.credit_hold,
  wholesaleTier: a.wholesale_tier,
  taxExempt: a.tax_exempt,
  notes: a.notes,
  outstanding: a.outstanding,
  creditWarning: a.credit_warning,
  priceListId: a.price_list_id,
  assignedUserId: a.assigned_user_id,
  updatedAt: toIso(a.updated_at),
});

export const CUSTOMER_LIST = defineList("crm", "customers", {
  read: (fn) => withOrdersRead("b2b.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => B2B_SELECT,
  toDto: (r: B2bRow) => toB2bAccount(r),
  binding: {
    from: B2B_FROM,
    root: sql`a`,
    base: sql`a.deleted_at is null`,
    q: (like) => sql`a.name ilike ${like} or a.tax_id ilike ${like}`,
    filters: {
      // Tiers are typed by hand: "Tier A", "tier  a" and "A" are the same one.
      tag: (values) =>
        anyOf(
          values.map((v) => {
            if (v === "inactive_45") return sql`a.updated_at < now() - interval '45 days'`;
            const tier = sql`regexp_replace(lower(btrim(a.wholesale_tier)), '\\s+', ' ', 'g')`;
            return v === "vip" ? sql`${tier} = 'vip'` : sql`${tier} in ('a', 'tier a', 'wholesale tier a')`;
          })
        ),
      assignee: oneOfIds(sql`a.assigned_user_id`), creditHold: flagIs(sql`a.credit_hold`), currency: oneOf(sql`a.currency`),
    },
    fields: { name: sql`a.name`, taxId: sql`a.tax_id`, outstanding: sql`o.outstanding`, creditLimit: sql`a.credit_limit`, createdAt: { at: sql`a.created_at` } },
    groups: {
      assignee: { key: sql`a.assigned_user_id`, lookup: (key) => sql`(select u.full_name from public.users u where u.id = ${key}::uuid)` },
      currency: { key: sql`a.currency`, label: sql`a.currency::text` },
      tier: { key: textKey(sql`a.wholesale_tier`), label: sql`btrim(a.wholesale_tier)` },
    },
    sorts: { name: sql`lower(a.name)`, createdAt: sql`a.created_at`, outstanding: sql`o.outstanding` },
    tie: sql`a.id`,
  },
});

/** For pickers: every account, up to 500. */
export async function listB2bAccounts(q?: string): Promise<B2bAccountDto[]> {
  return CUSTOMER_LIST.read(async (tx, role) => {
    const { where } = await searchCondition(tx, CUSTOMER_LIST, { q: q?.slice(0, 200) }, role);
    const rows = await tx.execute<B2bRow>(sql`${B2B_SELECT} where ${where} order by a.name limit 500`);
    return rows.map(toB2bAccount);
  });
}

// ---------------------------------------------------------------------------
// POS, series, FX
// ---------------------------------------------------------------------------
type SessionRow = {
  id: string;
  register_id: string;
  status: string;
  currency: string;
  opening_float: string;
  expected_cash: string | null;
  counted_cash: string | null;
  opened_at: DbTimestamp;
  closed_at: DbTimestamp | null;
};

function toSession(s: SessionRow): PosSessionDto {
  return {
    id: s.id,
    registerId: s.register_id,
    status: s.status,
    currency: s.currency.trim(),
    openingFloat: s.opening_float,
    expectedCash: s.expected_cash,
    countedCash: s.counted_cash,
    openedAt: toIso(s.opened_at),
    closedAt: iso(s.closed_at),
  };
}

export async function listPosRegisters(): Promise<PosRegisterDto[]> {
  return withOrdersRead("pos.sell", async (tx) => {
    const regs = await tx.execute<{
      id: string;
      warehouse_id: string;
      code: string;
      name: string;
      is_active: boolean;
      updated_at: DbTimestamp;
    }>(sql`select id, warehouse_id, code, name, is_active, updated_at from public.pos_registers order by code`);
    const sessions = await tx.execute<SessionRow>(sql`
      select id, register_id, status, currency::text as currency, opening_float::text as opening_float,
        expected_cash::text as expected_cash, counted_cash::text as counted_cash, opened_at, closed_at
      from public.pos_sessions where status = 'open'
    `);
    const open = new Map(sessions.map((s) => [s.register_id, toSession(s)]));
    return regs.map((r) => ({
      id: r.id,
      warehouseId: r.warehouse_id,
      code: r.code,
      name: r.name,
      isActive: r.is_active,
      openSession: open.get(r.id) ?? null,
      updatedAt: toIso(r.updated_at),
    }));
  });
}

/** Open registers a credit note can pay a cash refund from. */
export async function listCashRefundRegisters(): Promise<CashRefundRegisterDto[]> {
  return withOrdersRead("invoices.manage", async (tx) => {
    const rows = await tx.execute<{ id: string; code: string; name: string; currency: string }>(sql`
      select r.id, r.code, r.name, s.currency::text as currency
      from public.pos_sessions s join public.pos_registers r on r.tenant_id = s.tenant_id and r.id = s.register_id
      where s.status = 'open' order by r.code`);
    return rows.map((r) => ({ id: r.id, code: r.code, name: r.name, currency: r.currency.trim() }));
  });
}

/** Currency of the open session on a register (POS pricing needs it before the RPC). */
export async function openSessionCurrency(tx: DbTx, registerId: string): Promise<string | null> {
  const rows = await tx.execute<{ currency: string }>(sql`
    select currency::text as currency from public.pos_sessions
    where register_id = ${registerId}::uuid and status = 'open' limit 1
  `);
  return rows[0]?.currency.trim() ?? null;
}

export async function listDocumentSeries(): Promise<DocumentSeriesDto[]> {
  return withOrdersRead("invoices.manage", async (tx) => {
    const rows = await tx.execute<{
      series_key: string;
      prefix: string;
      padding: number;
      next_number: string;
      fiscal_year_label: string | null;
      pending_prefix: string | null;
      pending_prefix_from: DbTimestamp | null;
    }>(sql`
      select series_key, case when pending_prefix_from <= now() then pending_prefix else prefix end as prefix,
        padding, next_number::text as next_number, fiscal_year_label,
        case when pending_prefix_from > now() then pending_prefix end as pending_prefix,
        case when pending_prefix_from > now() then pending_prefix_from end as pending_prefix_from
      from public.invoice_number_series where series_key is not null order by series_key
    `);
    return rows.map((r) => ({
      seriesKey: r.series_key,
      prefix: r.prefix,
      padding: r.padding,
      nextNumber: r.next_number,
      fiscalYear: r.fiscal_year_label,
      pendingPrefix: r.pending_prefix,
      pendingFrom: toIso(r.pending_prefix_from),
    }));
  });
}

export async function listExchangeRates(): Promise<ExchangeRateDto[]> {
  return withOrdersRead("invoices.view", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      base_currency: string;
      quote_currency: string;
      rate: string;
      source: string | null;
      created_at: DbTimestamp;
    }>(sql`
      select id, base_currency::text as base_currency, quote_currency::text as quote_currency,
        rate::text as rate, source, created_at
      from public.exchange_rates order by created_at desc limit 200
    `);
    return rows.map((r) => ({
      id: r.id,
      baseCurrency: r.base_currency.trim(),
      quoteCurrency: r.quote_currency.trim(),
      rate: r.rate,
      source: r.source,
      createdAt: toIso(r.created_at),
    }));
  });
}
