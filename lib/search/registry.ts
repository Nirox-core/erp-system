/**
 * What each list can be filtered, ruled, grouped and sorted by. Client-safe. This is the only allowlist: a name that is not here
 * never reaches SQL, and lib/search/engine.ts maps every name to a fixed SQL expression.
 *
 * `needs` = the permission without which the name is refused (`forbidden`), wherever it is used. Cost and margin need
 * `catalog.view_cost`; document amounts need the money permission of their list.
 */
import type { Permission } from "../auth/rbac";
import { ITEM_KINDS, LEDGER_MOVEMENT_TYPES } from "../catalog/schemas.ts";
import { DEAL_STAGES, LEAD_STATUSES, QUOTE_STATUSES } from "../crm/schemas.ts";
import { SHIPMENT_STATUSES } from "../logistics/statuses.ts";
import { STORE_REF_PATTERN } from "../marketplace/store-ref.ts";
import { DOCUMENT_TYPES, ORDER_CHANNELS, ORDER_STATUSES, PAYMENT_TYPES } from "../orders/schemas.ts";
import { PO_STATUSES } from "../procurement/schemas.ts";
import { COD_STATUSES, FREIGHT_STATUSES, SETTLEMENT_STATUSES } from "../reconciliation/schemas.ts";

/** saved_searches.list_key (migration 042). */
export const LIST_KEYS = [
  "orders", "catalog_items", "catalog_products", "inventory", "ledger", "quotations", "invoices", "purchase_orders", "suppliers", "shipments",
  "crm", "reconciliation",
] as const;
export type ListKey = (typeof LIST_KEYS)[number];

export const DATE_BUCKETS = ["day", "week", "month"] as const;
export type DateBucket = (typeof DATE_BUCKETS)[number];

/**
 * A preset filter. Several values of one filter mean OR; different filters mean AND.
 * enum, code, uuid and flag values never hold a comma, so `?status=a,b` lists two; `text` values may, so they repeat the parameter.
 */
export type FilterDef = { needs?: Permission; /** Declared for a later step: refused like an unknown name. */ inactive?: true } & (
  | { kind: "enum"; values: readonly string[] }
  | { kind: "code"; pattern: RegExp }
  | { kind: "uuid" }
  | { kind: "text" }
  | { kind: "flag" }
  | { kind: "date" }
);
export type FieldType = "text" | "number" | "date";
export type FieldDef = { type: FieldType; needs?: Permission };
export type GroupDef = { kind: "value" | "date"; needs?: Permission };
export type SortDef = { needs?: Permission };
export type ListDef = {
  permission: Permission;
  filters: Record<string, FilterDef>;
  fields: Record<string, FieldDef>;
  groups: Record<string, GroupDef>;
  sorts: Record<string, SortDef>;
  defaultSort: { by: string; dir: "asc" | "desc" };
  /** Who sees group totals; absent = the list has none. */
  money?: Permission;
};

const text = { type: "text" } as const;
const number = { type: "number" } as const;
const date = { type: "date" } as const;
const flag = { kind: "flag" } as const;
const uuid = { kind: "uuid" } as const;
const byValue = { kind: "value" } as const;
const byDate = { kind: "date" } as const;
const CODE = { kind: "code", pattern: /^[a-z0-9_]{1,40}$/ } as const;
const COST = { type: "number", needs: "catalog.view_cost" } as const;

const ORDERS = {
  permission: "orders.view",
  money: "orders.view_money",
  filters: {
    status: { kind: "enum", values: ORDER_STATUSES },
    notCancelled: flag,
    /** due_soon = dispatch deadline within 4 hours; overdue = passed. */
    sla: { kind: "enum", values: ["due_soon", "overdue"] },
    stockShort: flag,
    /** check = a line was charged the default rate and nobody has checked it. */
    tax: { kind: "enum", values: ["check"] },
    orderDate: { kind: "date" },
    channel: { kind: "enum", values: ORDER_CHANNELS },
    store: uuid,
    paymentType: { kind: "enum", values: PAYMENT_TYPES },
    paymentStatus: { kind: "enum", values: ["unpaid", "partially_paid", "paid", "refunded"] },
    warehouse: uuid,
    // Ops Step 3 fills in the values, removes `inactive` and adds the SQL in lib/orders/queries.ts.
    labelStatus: { kind: "enum", values: [], inactive: true },
  },
  fields: {
    total: { type: "number", needs: "orders.view_money" },
    orderNumber: text,
    channelOrderId: text,
    storeOrderRef: text,
    customerName: text,
    orderDate: date,
    dispatchBy: date,
  },
  groups: {
    status: byValue, channel: byValue, store: byValue, customer: byValue, paymentType: byValue, warehouse: byValue, currency: byValue, orderDate: byDate,
  },
  sorts: { orderDate: {}, dispatchBy: {}, orderNumber: {}, customerName: {}, total: { needs: "orders.view_money" } },
  defaultSort: { by: "orderDate", dir: "desc" },
} as const satisfies ListDef;

const CATALOG = {
  permission: "catalog.view",
  filters: {
    /** Names items only; a Product has none. */
    itemKind: { kind: "enum", values: ITEM_KINDS },
    kind: { kind: "enum", values: ["simple", "parent", "variant", "bundle"] },
    lowStockOnly: flag,
    /** nowhere ignores the store. */
    listing: { kind: "enum", values: ["listed", "unlisted", "nowhere"] },
    stockAttention: flag,
    /** none = no code, unknown = a code without a rate, code:GST5 = that code. */
    tax: { kind: "code", pattern: /^(none|unknown|code:[A-Za-z0-9._ -]{1,40})$/ },
    category: { kind: "text" },
    brand: { kind: "text" },
    store: { kind: "code", pattern: STORE_REF_PATTERN },
  },
  fields: {
    sku: text, name: text, barcode: text, hsnSac: text, taxCode: text, category: text, brand: text,
    sellingPrice: number, mrp: number, available: number, reorderPoint: number, createdAt: date, updatedAt: date,
    costPrice: COST, purchaseCost: COST, extraCost: COST, marginPct: COST,
  },
  groups: { category: byValue, brand: byValue, type: byValue, taxCode: byValue },
  sorts: { sku: {}, name: {}, updatedAt: {}, available: {}, sellingPrice: {} },
  defaultSort: { by: "sku", dir: "asc" },
} as const satisfies ListDef;

const INVENTORY = {
  permission: "inventory.view",
  filters: { warehouseId: uuid, lowStockOnly: flag, category: { kind: "text" }, brand: { kind: "text" } },
  fields: {
    sku: text, name: text, available: number, reserved: number, damaged: number, inTransit: number, expired: number, lastMovementAt: date,
  },
  /** alert = out_of_stock, low_stock or none. */
  groups: { warehouse: byValue, category: byValue, brand: byValue, alert: byValue },
  sorts: { warehouse: {}, sku: {}, name: {}, available: {} },
  defaultSort: { by: "warehouse", dir: "asc" },
} as const satisfies ListDef;

const LEDGER = {
  permission: "inventory.ledger",
  filters: {
    movementType: { kind: "enum", values: LEDGER_MOVEMENT_TYPES },
    bucket: { kind: "enum", values: ["available", "reserved", "damaged", "in_transit"] },
    warehouseId: uuid, productId: uuid, transferId: uuid, createdDate: { kind: "date" },
  },
  fields: { sku: text, name: text, reason: text, quantity: number, createdAt: date },
  groups: { movementType: byValue, bucket: byValue, warehouse: byValue, product: byValue, user: byValue, createdDate: byDate },
  sorts: { createdAt: {} },
  defaultSort: { by: "createdAt", dir: "desc" },
} as const satisfies ListDef;

const QUOTATIONS = {
  permission: "quotes.view",
  money: "quotes.view",
  filters: {
    status: { kind: "enum", values: QUOTE_STATUSES },
    expired: flag,
    needsApproval: { kind: "flag", needs: "quotes.approve_margin" },
    assignee: uuid, dealId: uuid, leadId: uuid, b2bAccountId: uuid, createdDate: { kind: "date" },
  },
  fields: { total: { type: "number", needs: "quotes.view" }, quoteNumber: text, buyerName: text, expiresAt: date, createdAt: date },
  groups: { status: byValue, buyer: byValue, assignee: byValue, currency: byValue, createdDate: byDate },
  sorts: { createdAt: {}, expiresAt: {}, quoteNumber: {}, buyerName: {}, total: { needs: "quotes.view" } },
  defaultSort: { by: "createdAt", dir: "desc" },
} as const satisfies ListDef;

const INVOICES = {
  permission: "invoices.view",
  money: "invoices.view",
  filters: {
    status: { kind: "enum", values: ["draft", "issued", "partially_paid", "paid", "void"] },
    source: { kind: "enum", values: ["erp", "marketplace"] },
    invoiceType: { kind: "enum", values: DOCUMENT_TYPES },
    overdue: flag,
    channel: { kind: "enum", values: ORDER_CHANNELS },
    b2bAccountId: uuid,
    /** Also read from the older `from` and `to` parameters. */
    issuedDate: { kind: "date" },
  },
  fields: {
    total: { type: "number", needs: "invoices.view" }, balanceDue: { type: "number", needs: "invoices.view" },
    invoiceNumber: text, buyerName: text, dueDate: date, issuedAt: date,
  },
  groups: { status: byValue, source: byValue, invoiceType: byValue, channel: byValue, buyer: byValue, currency: byValue, issuedDate: byDate },
  sorts: { issuedAt: {}, dueDate: {}, invoiceNumber: {}, buyerName: {}, total: { needs: "invoices.view" }, balanceDue: { needs: "invoices.view" } },
  defaultSort: { by: "issuedAt", dir: "desc" },
} as const satisfies ListDef;

const PURCHASE_ORDERS = {
  permission: "procurement.view",
  money: "procurement.view",
  filters: {
    status: { kind: "enum", values: PO_STATUSES }, supplierId: uuid, warehouseId: uuid, createdDate: { kind: "date" }, expectedDate: { kind: "date" },
  },
  fields: {
    total: { type: "number", needs: "procurement.view" }, balanceDue: { type: "number", needs: "procurement.view" },
    poNumber: text, supplierName: text, expectedAt: date, dueDate: date, createdAt: date,
  },
  groups: { status: byValue, supplier: byValue, warehouse: byValue, currency: byValue, createdDate: byDate },
  sorts: { createdAt: {}, expectedAt: {}, dueDate: {}, poNumber: {}, supplierName: {}, total: { needs: "procurement.view" } },
  defaultSort: { by: "createdAt", dir: "desc" },
} as const satisfies ListDef;

const SUPPLIERS = {
  permission: "procurement.view",
  filters: { openOrders: flag, currency: { kind: "code", pattern: /^[A-Z]{3}$/ } },
  fields: { name: text, taxId: text, paymentTermsDays: number, leadTimeDays: number, createdAt: date },
  groups: { currency: byValue, paymentTermsDays: byValue },
  sorts: { name: {}, leadTimeDays: {}, createdAt: {} },
  defaultSort: { by: "name", dir: "asc" },
} as const satisfies ListDef;

const SHIPMENTS = {
  permission: "logistics.view",
  filters: {
    status: { kind: "enum", values: SHIPMENT_STATUSES },
    provider: CODE,
    route: { kind: "enum", values: ["courier", "manual", "marketplace"] },
    paymentMode: { kind: "enum", values: ["prepaid", "cod", "credit"] },
    /** Booked and on no manifest yet. */
    unmanifested: flag,
    warehouseId: uuid,
    createdDate: { kind: "date" },
  },
  fields: {
    awb: text, orderNumber: text, carrier: text, destinationCity: text, destinationPostalCode: text,
    /** The buyer's order total on a cash-on-delivery parcel. */
    codAmount: { type: "number", needs: "orders.view_money" }, createdAt: date,
  },
  groups: { status: byValue, provider: byValue, route: byValue, paymentMode: byValue, warehouse: byValue, destinationRegion: byValue, createdDate: byDate },
  sorts: { createdAt: {}, awb: {} },
  defaultSort: { by: "createdAt", dir: "desc" },
} as const satisfies ListDef;

const LEADS = {
  permission: "crm.view",
  filters: { status: { kind: "enum", values: LEAD_STATUSES }, source: { kind: "text" }, tag: { kind: "enum", values: ["vip", "inactive_45"] }, assignee: uuid, createdDate: { kind: "date" } },
  fields: { title: text, companyName: text, createdAt: date },
  groups: { status: byValue, source: byValue, assignee: byValue, createdDate: byDate },
  sorts: { createdAt: {}, title: {}, companyName: {} },
  defaultSort: { by: "createdAt", dir: "desc" },
} as const satisfies ListDef;

const DEALS = {
  permission: "crm.view",
  money: "crm.view",
  filters: { stage: { kind: "enum", values: DEAL_STAGES }, open: flag, assignee: uuid, expectedCloseDate: { kind: "date" } },
  fields: { name: text, customerName: text, amount: { type: "number", needs: "crm.view" }, expectedCloseDate: date, updatedAt: date },
  groups: { stage: byValue, assignee: byValue, customer: byValue, currency: byValue, expectedCloseDate: byDate },
  sorts: { updatedAt: {}, expectedCloseDate: {}, name: {}, amount: { needs: "crm.view" } },
  defaultSort: { by: "updatedAt", dir: "desc" },
} as const satisfies ListDef;

const CUSTOMERS = {
  permission: "b2b.view",
  filters: { tag: { kind: "enum", values: ["vip", "wholesale_tier_a", "inactive_45"] }, assignee: uuid, creditHold: flag, currency: { kind: "code", pattern: /^[A-Z]{3}$/ } },
  fields: { name: text, taxId: text, outstanding: { type: "number", needs: "b2b.view" }, creditLimit: { type: "number", needs: "b2b.view" }, createdAt: date },
  groups: { assignee: byValue, currency: byValue, tier: byValue },
  sorts: { name: {}, createdAt: {}, outstanding: { needs: "b2b.view" } },
  defaultSort: { by: "name", dir: "asc" },
} as const satisfies ListDef;

const SETTLEMENTS = {
  permission: "reconciliation.view",
  money: "reconciliation.view",
  filters: { status: { kind: "enum", values: SETTLEMENT_STATUSES }, channel: CODE, flagged: flag, periodEnd: { kind: "date" } },
  fields: {
    settlementRef: text, periodEnd: date, expectedPayout: { type: "number", needs: "reconciliation.view" },
    payoutVariance: { type: "number", needs: "reconciliation.view" },
  },
  groups: { status: byValue, channel: byValue, currency: byValue, periodEnd: byDate },
  sorts: { periodEnd: {}, settlementRef: {}, expectedPayout: { needs: "reconciliation.view" } },
  defaultSort: { by: "periodEnd", dir: "desc" },
} as const satisfies ListDef;

const FREIGHT = {
  permission: "reconciliation.view",
  money: "reconciliation.view",
  filters: { status: { kind: "enum", values: FREIGHT_STATUSES }, cod: { kind: "enum", values: COD_STATUSES }, overchargedOnly: flag, billedDate: { kind: "date" } },
  fields: {
    awb: text, orderNumber: text, carrier: text, billReference: text, billedAmount: { type: "number", needs: "reconciliation.view" },
    variance: { type: "number", needs: "reconciliation.view" }, billedAt: date,
  },
  groups: { status: byValue, cod: byValue, carrier: byValue, currency: byValue, billedDate: byDate },
  sorts: { updatedAt: {}, awb: {}, billedAmount: { needs: "reconciliation.view" }, variance: { needs: "reconciliation.view" } },
  defaultSort: { by: "updatedAt", dir: "desc" },
} as const satisfies ListDef;

/** Most lists have one view, `main`. CRM and reconciliation keep several tables under one saved_searches.list_key. */
export const LISTS = {
  orders: { path: "/orders", views: { main: ORDERS } },
  catalog_items: { path: "/catalog", views: { main: CATALOG } },
  catalog_products: { path: "/catalog", views: { main: CATALOG } },
  inventory: { path: "/inventory", views: { main: INVENTORY } },
  ledger: { path: "/inventory/ledger", views: { main: LEDGER } },
  quotations: { path: "/quotations", views: { main: QUOTATIONS } },
  invoices: { path: "/invoices", views: { main: INVOICES } },
  purchase_orders: { path: "/procurement", views: { main: PURCHASE_ORDERS } },
  suppliers: { path: "/procurement/suppliers", views: { main: SUPPLIERS } },
  shipments: { path: "/logistics", views: { main: SHIPMENTS } },
  crm: { path: "/crm", views: { leads: LEADS, customers: CUSTOMERS, deals: DEALS } },
  reconciliation: { path: "/reconciliation", views: { settlements: SETTLEMENTS, freight: FREIGHT } },
} as const satisfies Record<ListKey, { path: string; views: Record<string, ListDef> }>;

export type ViewOf<K extends ListKey> = keyof (typeof LISTS)[K]["views"] & string;
export type DefOf<K extends ListKey, V extends ViewOf<K>> = (typeof LISTS)[K]["views"][V];

/** Own names only: `view` comes from the request. */
export function listDef(listKey: ListKey, view: string): ListDef | null {
  const views: Record<string, ListDef> = LISTS[listKey].views;
  return Object.hasOwn(views, view) ? (views[view] ?? null) : null;
}
