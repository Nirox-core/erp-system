import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { fromDbAddress, fromRegisteredAddress } from "@/lib/orders/dto";
import { withOrdersRead } from "@/lib/orders/queries";
import { anyOf, flagIs, oneOf, oneOfIds, oneOfTexts, textKey } from "@/lib/search/compile";
import { defineList, requestFromParams, searchCondition, searchRows } from "@/lib/search/engine";
import type { SearchInput } from "@/lib/search/state";
import type { MembershipRole } from "@/types";

import {
  buildQuoteDetail,
  toQuoteBuyer,
  toTaxBreakdown,
  type ActivityDto,
  type BuyerSeller,
  type ContactDto,
  type Customer360,
  type DealDto,
  type LeadDto,
  type PriceListDetail,
  type PriceListDto,
  type QuoteDetail,
  type QuoteLineDto,
  type QuoteListItem,
  type QuoteSettingsDto,
} from "./dto";
import type { MarginStatus } from "./margin-core";
import { DEAL_STAGES } from "./schemas";

/**
 * Phase 5B reads. Every function runs in the caller's verified tenant transaction
 * (withOrdersRead: DB-derived role + permission). RLS narrows sales_rep to assigned leads / deals
 * and own / linked quotes, so no query here repeats that filter. Columns are listed explicitly:
 * cost, margin, floor and link-hash columns have no SELECT grant.
 */
const iso = (v: DbTimestamp | null): string | null => (v === null ? null : toIso(v));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type Paged<T> = { rows: T[]; total: number; page: number; pageSize: number };

// ---------------------------------------------------------------------------
// Leads, contacts, deals, activities
// ---------------------------------------------------------------------------
type LeadRow = {
  id: string;
  title: string;
  company_name: string | null;
  status: string;
  source: string | null;
  notes: string | null;
  b2b_account_id: string | null;
  price_list_id: string | null;
  assigned_user_id: string | null;
  assignee: string | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};

const LEAD_SELECT = sql`
  select l.id, l.title, l.company_name, l.status, l.source, l.notes, l.b2b_account_id, l.price_list_id,
    l.assigned_user_id, u.full_name as assignee, l.created_at, l.updated_at
  from public.crm_leads l left join public.users u on u.id = l.assigned_user_id`;

function toLead(r: LeadRow): LeadDto {
  return {
    id: r.id,
    title: r.title,
    companyName: r.company_name,
    status: r.status,
    source: r.source,
    notes: r.notes,
    b2bAccountId: r.b2b_account_id,
    priceListId: r.price_list_id,
    assignedUserId: r.assigned_user_id,
    assigneeName: r.assignee,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

const USER_NAME = (key: SQL) => sql`(select u.full_name from public.users u where u.id = ${key}::uuid)`;

export const LEAD_LIST = defineList("crm", "leads", {
  read: (fn) => withOrdersRead("crm.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => LEAD_SELECT,
  toDto: (r: LeadRow) => toLead(r),
  binding: {
    from: sql`public.crm_leads l`,
    root: sql`l`,
    base: sql`l.deleted_at is null`,
    q: (pattern) => sql`l.title ilike ${pattern} or l.company_name ilike ${pattern}`,
    filters: {
      status: oneOf(sql`l.status`),
      source: oneOfTexts(sql`l.source`),
      tag: (values) => anyOf(values.map((v) => (v === "vip" ? sql`lower(btrim(l.source)) = 'vip'` : sql`l.updated_at < now() - interval '45 days'`))),
      assignee: oneOfIds(sql`l.assigned_user_id`),
      createdDate: { at: sql`l.created_at` },
    },
    fields: { title: sql`l.title`, companyName: sql`l.company_name`, createdAt: { at: sql`l.created_at` } },
    groups: {
      status: { key: sql`l.status` },
      source: { key: textKey(sql`l.source`), label: sql`btrim(l.source)` },
      assignee: { key: sql`l.assigned_user_id`, lookup: USER_NAME },
      createdDate: { at: sql`l.created_at` },
    },
    sorts: { createdAt: sql`l.created_at`, title: sql`lower(l.title)`, companyName: sql`lower(l.company_name)` },
    tie: sql`l.id`,
  },
});

/** Filter values the list does not know are left out, as in older links. */
export function listLeads(f: { status?: string; q?: string; assignedUserId?: string; page: number; pageSize: number }): Promise<Paged<LeadDto>> {
  const raw = { status: f.status, assignee: f.assignedUserId, q: f.q?.slice(0, 200), page: f.page, pageSize: f.pageSize };
  return searchRows(LEAD_LIST, requestFromParams(LEAD_LIST, raw, { lenient: true }));
}

type ContactRow = {
  id: string;
  lead_id: string | null;
  b2b_account_id: string | null;
  full_name: string;
  email: string | null;
  phone: string | null;
  job_title: string | null;
  is_primary: boolean;
  updated_at: DbTimestamp;
};

async function queryContacts(tx: DbTx, where: SQL): Promise<ContactDto[]> {
  const rows = await tx.execute<ContactRow>(sql`
    select c.id, c.lead_id, c.b2b_account_id, c.full_name, c.email, c.phone, c.job_title, c.is_primary, c.updated_at
    from public.crm_contacts c where c.deleted_at is null and ${where}
    order by c.is_primary desc, c.full_name, c.id limit 200
  `);
  return rows.map((r) => ({
    id: r.id,
    leadId: r.lead_id,
    b2bAccountId: r.b2b_account_id,
    fullName: r.full_name,
    email: r.email,
    phone: r.phone,
    jobTitle: r.job_title,
    isPrimary: r.is_primary,
    updatedAt: toIso(r.updated_at),
  }));
}

type DealRow = {
  id: string;
  name: string;
  stage: string;
  amount: string | null;
  currency: string;
  lead_id: string | null;
  lead_title: string | null;
  lead_source: string | null;
  quote_numbers: string[];
  b2b_account_id: string | null;
  account_name: string | null;
  assigned_user_id: string | null;
  assignee: string | null;
  expected_close_date: string | null;
  notes: string | null;
  lost_reason: string | null;
  closed_at: DbTimestamp | null;
  updated_at: DbTimestamp;
};

const DEAL_FROM = sql`
  public.crm_deals d
  left join public.crm_leads l on l.id = d.lead_id
  left join public.b2b_accounts a on a.id = d.b2b_account_id`;
const DEAL_SELECT = sql`
  select d.id, d.name, d.stage, d.amount::text as amount, d.currency::text as currency, d.lead_id, l.title as lead_title, l.source as lead_source,
    array(select q.quote_number from public.quotations q where q.tenant_id = d.tenant_id and q.deal_id = d.id and q.deleted_at is null
      order by q.created_at desc, q.id limit 3) as quote_numbers,
    d.b2b_account_id, a.name as account_name, d.assigned_user_id, u.full_name as assignee,
    d.expected_close_date::text as expected_close_date, d.notes, d.lost_reason, d.closed_at, d.updated_at
  from ${DEAL_FROM}
  left join public.users u on u.id = d.assigned_user_id`;
const DEAL_CUSTOMER = sql`coalesce(a.name, l.company_name, l.title)`;

/** Every deal, closed ones included; the board (getDealPipeline) leaves out those closed more than 30 days ago. */
export const DEAL_LIST = defineList("crm", "deals", {
  read: (fn) => withOrdersRead("crm.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => DEAL_SELECT,
  toDto: (r: DealRow) => toDeal(r),
  binding: {
    from: DEAL_FROM,
    root: sql`d`,
    base: sql`d.deleted_at is null`,
    q: (pattern) => sql`d.name ilike ${pattern}`,
    filters: {
      stage: oneOf(sql`d.stage`),
      open: flagIs(sql`d.closed_at is null`),
      assignee: oneOfIds(sql`d.assigned_user_id`),
      expectedCloseDate: { on: sql`d.expected_close_date` },
    },
    fields: {
      name: sql`d.name`,
      customerName: DEAL_CUSTOMER,
      amount: sql`d.amount`,
      expectedCloseDate: { on: sql`d.expected_close_date` },
      updatedAt: { at: sql`d.updated_at` },
    },
    groups: {
      stage: { key: sql`d.stage` },
      assignee: { key: sql`d.assigned_user_id`, lookup: USER_NAME },
      customer: { key: textKey(DEAL_CUSTOMER), label: sql`btrim(${DEAL_CUSTOMER})` },
      currency: { key: sql`d.currency`, label: sql`d.currency::text` },
      expectedCloseDate: { on: sql`d.expected_close_date` },
    },
    sorts: { updatedAt: sql`d.updated_at`, expectedCloseDate: sql`d.expected_close_date`, name: sql`lower(d.name)`, amount: sql`d.amount` },
    tie: sql`d.id`,
    money: { amount: sql`coalesce(d.amount, 0)`, currency: sql`d.currency` },
  },
});

async function queryDeals(tx: DbTx, conds: SQL[], limit: number): Promise<DealDto[]> {
  const rows = await tx.execute<DealRow>(sql`
    ${DEAL_SELECT}
    where ${sql.join([sql`d.deleted_at is null`, ...conds], sql` and `)}
    order by d.updated_at desc, d.id limit ${limit}
  `);
  return rows.map(toDeal);
}

function toDeal(r: DealRow): DealDto {
  return {
    id: r.id,
    name: r.name,
    stage: r.stage,
    amount: r.amount,
    currency: r.currency.trim(),
    leadId: r.lead_id,
    leadTitle: r.lead_title,
    leadSource: r.lead_source,
    quoteNumbers: r.quote_numbers,
    b2bAccountId: r.b2b_account_id,
    b2bAccountName: r.account_name,
    assignedUserId: r.assigned_user_id,
    assigneeName: r.assignee,
    expectedCloseDate: r.expected_close_date,
    notes: r.notes,
    lostReason: r.lost_reason,
    closedAt: iso(r.closed_at),
    updatedAt: toIso(r.updated_at),
  };
}

/** One deal by id, so a deep link works even when the board's filters or caps leave it out. */
export async function getDeal(id: string): Promise<DealDto | null> {
  return withOrdersRead("crm.view", async (tx) => (await queryDeals(tx, [sql`d.id = ${id}::uuid`], 1))[0] ?? null);
}

/** The whole timeline of one deal: notes and completed items included. */
export async function listDealActivities(dealId: string): Promise<ActivityDto[]> {
  return withOrdersRead("crm.view", (tx) => queryActivities(tx, sql`a.deal_id = ${dealId}::uuid`, sql`a.created_at desc`, 100));
}

export const PIPELINE_LIMIT = 500;

/** Kanban source: open deals plus deals closed in the last 30 days, with count / value per stage. Takes the search of the deals list. */
export async function getDealPipeline(search: SearchInput = {}): Promise<{
  deals: DealDto[];
  stages: { stage: string; count: number; totals: { currency: string; amount: string }[] }[];
  truncated: boolean;
}> {
  return DEAL_LIST.read(async (tx, role) => {
    const { where } = await searchCondition(tx, DEAL_LIST, search, role);
    const conds: SQL[] = [where, sql`(d.closed_at is null or d.closed_at > now() - interval '30 days')`];
    const deals = await queryDeals(tx, conds, PIPELINE_LIMIT + 1);
    const sums = await tx.execute<{ stage: string; currency: string; n: number; amount: string }>(sql`
      select d.stage, d.currency::text as currency, count(*)::int as n, coalesce(sum(d.amount), 0)::text as amount
      from ${DEAL_FROM} where ${sql.join([sql`d.deleted_at is null`, ...conds], sql` and `)} group by 1, 2 order by 2
    `);
    return {
      deals: deals.slice(0, PIPELINE_LIMIT),
      truncated: deals.length > PIPELINE_LIMIT,
      stages: DEAL_STAGES.map((stage) => {
        const own = sums.filter((s) => s.stage === stage);
        return {
          stage,
          count: own.reduce((n, s) => n + s.n, 0),
          totals: own.map((s) => ({ currency: s.currency.trim(), amount: s.amount })),
        };
      }),
    };
  });
}

type ActivityRow = {
  id: string;
  activity_type: string;
  subject: string | null;
  notes: string | null;
  due_at: DbTimestamp | null;
  completed_at: DbTimestamp | null;
  lead_id: string | null;
  deal_id: string | null;
  b2b_account_id: string | null;
  quotation_id: string | null;
  author: string | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};

async function queryActivities(tx: DbTx, where: SQL, order: SQL, limit: number): Promise<ActivityDto[]> {
  const rows = await tx.execute<ActivityRow>(sql`
    select a.id, a.activity_type, a.subject, a.notes, a.due_at, a.completed_at, a.lead_id, a.deal_id, a.b2b_account_id,
      a.quotation_id, u.full_name as author, a.created_at, a.updated_at
    from public.crm_activities a left join public.users u on u.id = a.created_by
    where ${where} order by ${order}, a.id limit ${limit}
  `);
  return rows.map((r) => ({
    id: r.id,
    activityType: r.activity_type,
    subject: r.subject,
    notes: r.notes,
    dueAt: iso(r.due_at),
    completedAt: iso(r.completed_at),
    leadId: r.lead_id,
    dealId: r.deal_id,
    b2bAccountId: r.b2b_account_id,
    quotationId: r.quotation_id,
    createdByName: r.author,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  }));
}

/** Follow-ups that are still open, most overdue first. */
export async function listOpenFollowUps(limit = 100): Promise<ActivityDto[]> {
  return withOrdersRead("crm.view", (tx) =>
    queryActivities(tx, sql`a.completed_at is null and a.due_at is not null`, sql`a.due_at`, Math.min(Math.max(limit, 1), 200))
  );
}

/** Members who can own leads, deals and quotes (names only). */
export async function listAssignees(): Promise<{ userId: string; name: string; role: string }[]> {
  return withOrdersRead("crm.assign", async (tx) => {
    const rows = await tx.execute<{ user_id: string; name: string | null; role: string }>(sql`
      select tm.user_id, coalesce(nullif(u.full_name, ''), u.email) as name, tm.role::text as role
      from public.tenant_memberships tm join public.users u on u.id = tm.user_id and u.deleted_at is null
      where tm.tenant_id = app.current_tenant_id() and tm.role::text in ('tenant_admin', 'operations_manager', 'sales_rep')
      order by 2
    `);
    return rows.map((r) => ({ userId: r.user_id, name: r.name ?? "", role: r.role }));
  });
}

// ---------------------------------------------------------------------------
// Price lists
// ---------------------------------------------------------------------------
type PriceListRow = {
  id: string;
  name: string;
  description: string | null;
  currency: string;
  is_default: boolean;
  is_active: boolean;
  items: number;
  updated_at: DbTimestamp;
};
const PRICE_LIST_COLUMNS = sql`
  p.id, p.name, p.description, p.currency::text as currency, p.is_default, p.is_active, p.updated_at,
  (select count(*)::int from public.price_list_items i where i.tenant_id = p.tenant_id and i.price_list_id = p.id) as items`;
const toPriceList = (r: PriceListRow): PriceListDto => ({
  id: r.id,
  name: r.name,
  description: r.description,
  currency: r.currency.trim(),
  isDefault: r.is_default,
  isActive: r.is_active,
  itemCount: r.items,
  updatedAt: toIso(r.updated_at),
});

export async function listPriceLists(): Promise<{ lists: PriceListDto[]; featureEnabled: boolean }> {
  return withOrdersRead("pricelists.view", async (tx) => {
    const flag = await tx.execute<{ on: boolean }>(sql`select app.feature_enabled('price_lists') as on`);
    const rows = await tx.execute<PriceListRow>(sql`
      select ${PRICE_LIST_COLUMNS} from public.price_lists p order by p.is_active desc, p.name limit 500
    `);
    return { lists: rows.map(toPriceList), featureEnabled: flag[0]?.on === true };
  });
}

export async function getPriceList(id: string): Promise<PriceListDetail | null> {
  if (!UUID.test(id)) return null;
  return withOrdersRead("pricelists.view", async (tx) => {
    const rows = await tx.execute<PriceListRow>(sql`select ${PRICE_LIST_COLUMNS} from public.price_lists p where p.id = ${id}::uuid`);
    const list = rows[0];
    if (!list) return null;
    const items = await tx.execute<{ id: string; product_id: string; sku: string; name: string; min_qty: string; unit_price: string }>(sql`
      select i.id, i.product_id, p.sku, p.name, i.min_qty::text as min_qty, i.unit_price::text as unit_price
      from public.price_list_items i join public.products p on p.id = i.product_id and p.deleted_at is null
      where i.price_list_id = ${id}::uuid order by p.sku, i.min_qty
    `);
    return {
      ...toPriceList(list),
      items: items.map((i) => ({
        id: i.id,
        productId: i.product_id,
        sku: i.sku,
        name: i.name,
        minQty: i.min_qty,
        unitPrice: i.unit_price,
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// Quotations
// ---------------------------------------------------------------------------
type QuoteRow = {
  id: string;
  quote_number: string;
  revision: number;
  status: string;
  expired: boolean;
  buyer_name: string | null;
  currency: string;
  grand_total: string;
  margin_status: MarginStatus;
  requires_margin_approval: boolean;
  has_public_link: boolean;
  deal_id: string | null;
  lead_id: string | null;
  b2b_account_id: string | null;
  assigned_user_id: string | null;
  assignee: string | null;
  expires_at: DbTimestamp | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};
const QUOTE_LIST_COLUMNS = sql`
  q.id, q.quote_number, q.revision, q.status, (q.status in ('sent', 'revision_requested') and q.expires_at <= now()) as expired,
  q.buyer->>'name' as buyer_name, q.currency::text as currency, q.grand_total::text as grand_total, q.margin_status,
  q.requires_margin_approval, q.has_public_link, q.deal_id, q.lead_id, q.b2b_account_id, q.assigned_user_id,
  (select u.full_name from public.users u where u.id = q.assigned_user_id) as assignee, q.expires_at, q.created_at, q.updated_at`;

const toQuoteListItem = (r: QuoteRow): QuoteListItem => ({
  id: r.id,
  quoteNumber: r.quote_number,
  revision: r.revision,
  status: r.status,
  expired: r.expired === true,
  buyerName: r.buyer_name,
  currency: r.currency.trim(),
  grandTotal: r.grand_total,
  marginStatus: r.margin_status,
  requiresMarginApproval: r.requires_margin_approval,
  hasPublicLink: r.has_public_link,
  dealId: r.deal_id,
  leadId: r.lead_id,
  b2bAccountId: r.b2b_account_id,
  assignedUserId: r.assigned_user_id,
  assigneeName: r.assignee,
  expiresAt: iso(r.expires_at),
  createdAt: toIso(r.created_at),
  updatedAt: toIso(r.updated_at),
});

async function queryQuotes(tx: DbTx, conds: SQL[], limit: number, offset = 0): Promise<QuoteListItem[]> {
  const rows = await tx.execute<QuoteRow>(sql`
    select ${QUOTE_LIST_COLUMNS} from public.quotations q
    where ${sql.join([sql`q.deleted_at is null`, ...conds], sql` and `)}
    order by q.created_at desc, q.id limit ${limit} offset ${offset}
  `);
  return rows.map(toQuoteListItem);
}

const QUOTE_BUYER = sql`(q.buyer->>'name')`;

export const QUOTATION_LIST = defineList("quotations", "main", {
  read: (fn) => withOrdersRead("quotes.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`select ${QUOTE_LIST_COLUMNS} from public.quotations q`,
  toDto: (r: QuoteRow) => toQuoteListItem(r),
  binding: {
    from: sql`public.quotations q`,
    root: sql`q`,
    base: sql`q.deleted_at is null`,
    q: (pattern) => sql`q.quote_number ilike ${pattern} or ${QUOTE_BUYER} ilike ${pattern}`,
    filters: {
      status: oneOf(sql`q.status`),
      expired: flagIs(sql`q.status in ('sent', 'revision_requested') and q.expires_at <= now()`),
      needsApproval: flagIs(sql`q.status = 'pending_margin_approval'`),
      assignee: oneOfIds(sql`q.assigned_user_id`),
      dealId: oneOfIds(sql`q.deal_id`),
      leadId: oneOfIds(sql`q.lead_id`),
      b2bAccountId: oneOfIds(sql`q.b2b_account_id`),
      createdDate: { at: sql`q.created_at` },
    },
    fields: {
      total: sql`q.grand_total`,
      quoteNumber: sql`q.quote_number`,
      buyerName: QUOTE_BUYER,
      expiresAt: { at: sql`q.expires_at` },
      createdAt: { at: sql`q.created_at` },
    },
    groups: {
      status: { key: sql`q.status` },
      buyer: { key: textKey(QUOTE_BUYER), label: sql`btrim(${QUOTE_BUYER})` },
      assignee: { key: sql`q.assigned_user_id`, lookup: USER_NAME },
      currency: { key: sql`q.currency`, label: sql`q.currency::text` },
      createdDate: { at: sql`q.created_at` },
    },
    sorts: {
      createdAt: sql`q.created_at`,
      expiresAt: sql`q.expires_at`,
      quoteNumber: sql`q.quote_number`,
      buyerName: sql`lower(${QUOTE_BUYER})`,
      total: sql`q.grand_total`,
    },
    tie: sql`q.id`,
    money: { amount: sql`q.grand_total`, currency: sql`q.currency`, base: { amount: sql`q.base_grand_total`, currency: sql`q.base_currency` } },
  },
});

/** Filter values the list does not know are left out, as in older links. */
export function listQuotations(f: {
  status?: string;
  q?: string;
  dealId?: string;
  leadId?: string;
  b2bAccountId?: string;
  page: number;
  pageSize: number;
}): Promise<Paged<QuoteListItem>> {
  return searchRows(QUOTATION_LIST, requestFromParams(QUOTATION_LIST, { ...f, q: f.q?.slice(0, 200) }, { lenient: true }));
}

type QuoteDetailRow = QuoteRow & {
  contact_id: string | null;
  price_list_id: string | null;
  warehouse_id: string | null;
  buyer: unknown;
  billing_address: unknown;
  shipping_address: unknown;
  buyer_notes: string | null;
  internal_notes: string | null;
  terms: string | null;
  tax_profile_id: string | null;
  tax_regime: string | null;
  prices_include_tax: boolean;
  place_of_supply: string | null;
  reverse_charge: boolean;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  rounding_adjustment: string;
  base_currency: string | null;
  exchange_rate: string | null;
  base_grand_total: string | null;
  show_images: boolean;
  show_mrp: boolean;
  margin_decision: string;
  margin_decided_at: DbTimestamp | null;
  margin_decision_note: string | null;
  sent_at: DbTimestamp | null;
  accepted_at: DbTimestamp | null;
  accepted_by_name: string | null;
  accepted_via: string | null;
  revision_requested_at: DbTimestamp | null;
  buyer_message: string | null;
  reserve_on_accept: boolean;
  reservation_state: string;
  converted_kind: string | null;
  converted_order_id: string | null;
  converted_invoice_id: string | null;
  converted_at: DbTimestamp | null;
};

type QuoteItemRow = {
  id: string;
  line_no: number;
  product_id: string | null;
  sku: string | null;
  description: string;
  hsn_sac: string | null;
  uom: string;
  quantity: string;
  mrp: string | null;
  list_unit_price: string | null;
  price_source: string;
  buyer_unit_price: string;
  discount: string;
  taxable_value: string;
  tax_rate: string;
  tax_amount: string;
  tax_components: { code?: unknown; rate?: unknown; amount?: unknown }[] | null;
  line_total: string;
  tax_code: string | null;
  note_kind: "fallback" | "override" | null;
  note_reason: string | null;
};

const toQuoteLine = (r: QuoteItemRow): QuoteLineDto => ({
  id: r.id,
  lineNo: r.line_no,
  productId: r.product_id,
  sku: r.sku,
  description: r.description,
  hsnSac: r.hsn_sac,
  uom: r.uom,
  quantity: r.quantity,
  mrp: r.mrp,
  listUnitPrice: r.list_unit_price,
  priceSource: r.price_source,
  unitPrice: r.buyer_unit_price,
  discount: r.discount,
  taxableValue: r.taxable_value,
  taxRate: r.tax_rate,
  taxAmount: r.tax_amount,
  taxComponents: (Array.isArray(r.tax_components) ? r.tax_components : []).map((c) => ({
    code: String(c.code ?? ""),
    rate: String(c.rate ?? "0"),
    amount: String(c.amount ?? "0"),
  })),
  lineTotal: r.line_total,
  taxCode: r.tax_code,
  taxNote: r.note_kind ? { kind: r.note_kind, reason: r.note_reason } : null,
});

/** Full quote for one role. Cost / margin keys exist only in the admin / operations_manager shape. */
export async function loadQuotation(tx: DbTx, id: string, role: MembershipRole): Promise<QuoteDetail | null> {
  const rows = await tx.execute<QuoteDetailRow>(sql`
    select ${QUOTE_LIST_COLUMNS}, q.contact_id, q.price_list_id, q.warehouse_id, q.buyer, q.billing_address, q.shipping_address,
      q.buyer_notes, q.internal_notes, q.terms, q.tax_profile_id, q.tax_regime, q.prices_include_tax, q.place_of_supply,
      q.reverse_charge, q.subtotal::text as subtotal, q.discount_total::text as discount_total, q.tax_total::text as tax_total,
      q.rounding_adjustment::text as rounding_adjustment, q.base_currency::text as base_currency,
      q.exchange_rate::text as exchange_rate, q.base_grand_total::text as base_grand_total, q.show_images, q.show_mrp,
      q.margin_decision, q.margin_decided_at, q.margin_decision_note, q.sent_at, q.accepted_at, q.accepted_by_name,
      q.accepted_via, q.revision_requested_at, q.buyer_message, q.reserve_on_accept, q.reservation_state, q.converted_kind,
      q.converted_order_id, q.converted_invoice_id, q.converted_at
    from public.quotations q where q.id = ${id}::uuid and q.deleted_at is null
  `);
  const r = rows[0];
  if (!r) return null;
  const items = await tx.execute<QuoteItemRow>(sql`
    select i.id, i.line_no, i.product_id, i.sku, i.description, i.hsn_sac, i.uom, i.quantity::text as quantity, i.mrp::text as mrp,
      i.list_unit_price::text as list_unit_price, i.price_source, i.buyer_unit_price::text as buyer_unit_price,
      i.discount::text as discount, i.taxable_value::text as taxable_value, i.tax_rate::text as tax_rate,
      i.tax_amount::text as tax_amount, i.tax_components, i.line_total::text as line_total, i.tax_code,
      n.kind as note_kind, n.reason as note_reason
    from public.quotation_items i
    left join public.document_tax_notes n on n.tenant_id = i.tenant_id and n.quotation_id = i.quotation_id and n.line_no = i.line_no
    where i.quotation_id = ${id}::uuid order by i.line_no
  `);
  const breakdown = await tx.execute<{ code: string; rate: string; taxable_value: string; amount: string }>(sql`
    select c->>'code' as code, c->>'rate' as rate, sum(i.taxable_value)::text as taxable_value, sum((c->>'amount')::numeric)::text as amount
    from public.quotation_items i cross join lateral jsonb_array_elements(i.tax_components) c
    where i.quotation_id = ${id}::uuid group by 1, 2 order by 1, 2
  `);
  const revisions = await tx.execute<{
    from_revision: number;
    to_revision: number;
    change_summary: string | null;
    created_at: DbTimestamp;
    snapshot: Record<string, unknown>;
  }>(sql`
    select from_revision, to_revision, change_summary, created_at, snapshot
    from public.quotation_revisions where quotation_id = ${id}::uuid order by to_revision desc limit 50
  `);
  let internal: Parameters<typeof buildQuoteDetail>[2] = null;
  if (can(role, "quotes.view_cost")) {
    const margins = await tx.execute<{ item_id: string | null; cost_price: string | null; margin_pct: string | null }>(sql`
      select item_id, cost_price::text as cost_price, margin_pct::text as margin_pct from app.quote_margins(array[${id}]::uuid[])
    `);
    const floor = await tx.execute<{ floor: string | null }>(sql`select app.quote_min_margin()::text as floor`);
    internal = {
      margins: margins.map((m) => ({ itemId: m.item_id, costPrice: m.cost_price, marginPct: m.margin_pct })),
      minMarginPct: floor[0]?.floor ?? null,
    };
  }
  return buildQuoteDetail(
    {
      ...toQuoteListItem(r),
      contactId: r.contact_id,
      priceListId: r.price_list_id,
      warehouseId: r.warehouse_id,
      buyer: toQuoteBuyer(r.buyer),
      billingAddress: fromDbAddress(r.billing_address),
      shippingAddress: fromDbAddress(r.shipping_address),
      buyerNotes: r.buyer_notes,
      internalNotes: r.internal_notes,
      terms: r.terms,
      taxProfileId: r.tax_profile_id,
      taxRegime: r.tax_regime,
      pricesIncludeTax: r.prices_include_tax,
      placeOfSupply: r.place_of_supply,
      reverseCharge: r.reverse_charge,
      subtotal: r.subtotal,
      discountTotal: r.discount_total,
      taxTotal: r.tax_total,
      roundingAdjustment: r.rounding_adjustment,
      baseCurrency: r.base_currency?.trim() ?? null,
      exchangeRate: r.exchange_rate,
      baseGrandTotal: r.base_grand_total,
      showImages: r.show_images,
      showMrp: r.show_mrp,
      marginDecision: r.margin_decision,
      marginDecidedAt: iso(r.margin_decided_at),
      marginDecisionNote: r.margin_decision_note,
      sentAt: iso(r.sent_at),
      acceptedAt: iso(r.accepted_at),
      acceptedByName: r.accepted_by_name,
      acceptedVia: r.accepted_via,
      revisionRequestedAt: iso(r.revision_requested_at),
      buyerMessage: r.buyer_message,
      reserveOnAccept: r.reserve_on_accept,
      reservationState: r.reservation_state,
      convertedKind: r.converted_kind,
      convertedOrderId: r.converted_order_id,
      convertedInvoiceId: r.converted_invoice_id,
      convertedAt: iso(r.converted_at),
      taxBreakdown: toTaxBreakdown(breakdown),
      revisions: revisions.map((v) => ({
        fromRevision: v.from_revision,
        toRevision: v.to_revision,
        changeSummary: v.change_summary,
        createdAt: toIso(v.created_at),
        snapshot: v.snapshot,
      })),
    },
    items.map(toQuoteLine),
    internal
  );
}

export async function getQuotation(id: string): Promise<QuoteDetail | null> {
  if (!UUID.test(id)) return null;
  return withOrdersRead("quotes.view", (tx, ctx) => loadQuotation(tx, id, ctx.role));
}

/** Seller block + thumbnail paths for the staff PDF (same fields the public function returns). */
export async function loadQuoteDocumentContext(
  tx: DbTx,
  quote: QuoteDetail
): Promise<{ seller: BuyerSeller; timeZone: string; logoPath: string | null; images: { lineNo: number; path: string }[] }> {
  const rows = await tx.execute<{
    name: string;
    legal_name: string | null;
    country_code: string | null;
    quote_footer: string | null;
    accent_color: string | null;
    logo_path: string | null;
    timezone: string | null;
    registered_address: unknown;
    support_email: string | null;
    support_phone: string | null;
    tax_id: string | null;
  }>(sql`
    select t.registered_address, t.support_email, t.support_phone, t.name, t.legal_name, t.country_code::text as country_code, t.quote_footer, t.accent_color, t.logo_path, t.timezone,
      (select tp.config->>'tax_id' from public.tax_profiles tp where tp.id = ${quote.taxProfileId}::uuid) as tax_id
    from public.tenants t where t.id = app.current_tenant_id()
  `);
  const t = rows[0];
  const images = quote.showImages
    ? await tx.execute<{ line_no: number; path: string }>(sql`
        select i.line_no, pi.storage_path as path from public.quotation_items i
        cross join lateral (select x.storage_path from public.product_images x
          where x.tenant_id = i.tenant_id and x.product_id = i.product_id order by x.sort_order, x.created_at limit 1) pi
        where i.quotation_id = ${quote.id}::uuid order by i.line_no
      `)
    : [];
  return {
    seller: {
      name: t?.name ?? "",
      legalName: t?.legal_name ?? null,
      countryCode: t?.country_code ?? null,
      taxId: t?.tax_id ?? null,
      address: fromRegisteredAddress(t?.registered_address),
      supportEmail: t?.support_email ?? null,
      supportPhone: t?.support_phone ?? null,
      footer: t?.quote_footer ?? null,
      accentColor: t?.accent_color ?? null,
      logoUrl: null,
    },
    timeZone: t?.timezone ?? "UTC",
    logoPath: t?.logo_path ?? null,
    images: images.map((i) => ({ lineNo: i.line_no, path: i.path })),
  };
}

export async function getQuoteSettings(): Promise<QuoteSettingsDto> {
  return withOrdersRead("quotes.view", async (tx) => {
    const rows = await tx.execute<{
      validity_days: number;
      reserve_on_accept: boolean;
      default_terms: string | null;
      updated_at: DbTimestamp;
    }>(sql`select validity_days, reserve_on_accept, default_terms, updated_at from public.quote_settings`);
    const floor = await tx.execute<{ floor: string | null }>(sql`select app.quote_min_margin()::text as floor`);
    const r = rows[0];
    return {
      minMarginPct: floor[0]?.floor ?? null,
      validityDays: r?.validity_days ?? 15,
      reserveOnAccept: r?.reserve_on_accept ?? false,
      defaultTerms: r?.default_terms ?? null,
      updatedAt: r ? toIso(r.updated_at) : null,
    };
  });
}

export async function getQuoteFunnel(): Promise<{ status: string; count: number; value: string; expired: number }[]> {
  return withOrdersRead("quotes.view", async (tx) => {
    const rows = await tx.execute<{ status: string; n: number; value: string; expired: number }>(sql`
      select status, quote_count::int as n, coalesce(pipeline_value, 0)::text as value, expired_count::int as expired
      from public.v_crm_quote_funnel order by status
    `);
    return rows.map((r) => ({ status: r.status, count: r.n, value: r.value, expired: r.expired }));
  });
}

// ---------------------------------------------------------------------------
// Customer 360
// ---------------------------------------------------------------------------
type AccountRow = {
  id: string;
  name: string;
  legal_name: string | null;
  tax_id: string | null;
  email: string | null;
  phone: string | null;
  billing_address: unknown;
  shipping_address: unknown;
  place_of_supply: string | null;
  currency: string | null;
  price_list_id: string | null;
  price_list_name: string | null;
  assigned_user_id: string | null;
  assignee: string | null;
  credit_limit: string | null;
  credit_terms: string;
  credit_hold: boolean;
  base_currency: string;
  updated_at: DbTimestamp;
};

/**
 * One customer across CRM, orders, quotes and receivables, from a lead or a B2B account.
 * sales_rep: only an assigned lead / account (anything else reads as missing) and no credit block
 * (their invoice RLS would show a partial, misleading balance). Other rows follow each table's RLS.
 */
export async function getCustomer360(ref: { leadId?: string; b2bAccountId?: string }): Promise<Customer360 | null> {
  const leadId = ref.leadId && UUID.test(ref.leadId) ? ref.leadId : null;
  const askedAccount = ref.b2bAccountId && UUID.test(ref.b2bAccountId) ? ref.b2bAccountId : null;
  if (!leadId && !askedAccount) return null;
  return withOrdersRead("crm.view", async (tx, { role }) => {
    const isRep = role === "sales_rep";
    const lead = leadId ? ((await tx.execute<LeadRow>(sql`${LEAD_SELECT} where l.deleted_at is null and ${sql`l.id = ${leadId}::uuid`}`)).map(toLead))[0] ?? null : null;
    if (leadId && !lead) return null;
    const accountId = askedAccount ?? lead?.b2bAccountId ?? null;
    const accounts = accountId
      ? await tx.execute<AccountRow>(sql`
          select a.id, a.name, a.legal_name, a.tax_id, a.email, a.phone, a.billing_address, a.shipping_address, a.place_of_supply,
            a.currency::text as currency, a.price_list_id, pl.name as price_list_name, a.assigned_user_id, u.full_name as assignee,
            a.credit_limit::text as credit_limit, a.credit_terms, a.credit_hold, t.base_currency::text as base_currency, a.updated_at
          from public.b2b_accounts a
          join public.tenants t on t.id = a.tenant_id
          left join public.price_lists pl on pl.id = a.price_list_id
          left join public.users u on u.id = a.assigned_user_id
          where a.id = ${accountId}::uuid and a.deleted_at is null
            and (${!isRep} or a.assigned_user_id = app.current_app_user_id()
                 or exists (select 1 from public.crm_leads l where l.b2b_account_id = a.id and l.deleted_at is null))
        `)
      : [];
    const acct = accounts[0] ?? null;
    if (!lead && !acct) return null;
    const acctId = acct?.id ?? null;
    const lId = lead?.id ?? null;
    const linked = (t: SQL) => sql`(${t}.lead_id = ${lId}::uuid or ${t}.b2b_account_id = ${acctId}::uuid)`;

    const contacts = await queryContacts(tx, linked(sql`c`));
    const deals = await queryDeals(tx, [linked(sql`d`)], 100);
    const quotations = await queryQuotes(tx, [linked(sql`q`)], 100);
    const activities = await queryActivities(
      tx,
      sql`(${linked(sql`a`)}
        or a.deal_id in (select d.id from public.crm_deals d where ${linked(sql`d`)})
        or a.quotation_id in (select q.id from public.quotations q where ${linked(sql`q`)}))`,
      sql`a.created_at desc`,
      100
    );
    const orders = await tx.execute<{
      id: string;
      order_number: string | null;
      status: string;
      currency: string;
      grand_total: string | null;
      placed_at: DbTimestamp;
    }>(sql`
      select o.id, o.order_number, o.status, o.currency::text as currency, o.grand_total::text as grand_total,
        coalesce(o.placed_at, o.created_at) as placed_at
      from public.orders o
      where o.deleted_at is null and (o.b2b_account_id = ${acctId}::uuid
        or o.id in (select q.converted_order_id from public.quotations q where ${linked(sql`q`)} and q.converted_order_id is not null))
      order by 6 desc, o.id limit 50
    `);

    let credit: Customer360["credit"] = null;
    if (acct && !isRep && can(role, "invoices.view")) {
      const due = await tx.execute<{ outstanding: string; overdue: string; n: number }>(sql`
        select coalesce(sum(x.due), 0)::text as outstanding,
          coalesce(sum(x.due) filter (where x.due_date < current_date), 0)::text as overdue,
          count(*) filter (where x.due_date < current_date and x.due > 0)::int as n
        from (select i.due_date, round(i.balance_due * coalesce(i.exchange_rate, 1), 4) as due from public.invoices i
          where i.b2b_account_id = ${acct.id}::uuid and i.deleted_at is null and i.source = 'erp'
            and i.invoice_type = 'tax_invoice' and i.status in ('issued', 'partially_paid')) x
      `);
      credit = {
        currency: acct.base_currency.trim(),
        creditLimit: acct.credit_limit,
        creditTerms: acct.credit_terms,
        creditHold: acct.credit_hold,
        outstanding: due[0]?.outstanding ?? "0",
        overdue: due[0]?.overdue ?? "0",
        overdueInvoices: due[0]?.n ?? 0,
      };
    }
    return {
      lead,
      account: acct && {
        id: acct.id,
        name: acct.name,
        legalName: acct.legal_name,
        taxId: acct.tax_id,
        email: acct.email,
        phone: acct.phone,
        billingAddress: fromDbAddress(acct.billing_address),
        shippingAddress: fromDbAddress(acct.shipping_address),
        placeOfSupply: acct.place_of_supply,
        currency: acct.currency?.trim() ?? null,
        priceListId: acct.price_list_id,
        priceListName: acct.price_list_name,
        assignedUserId: acct.assigned_user_id,
        assigneeName: acct.assignee,
        updatedAt: toIso(acct.updated_at),
      },
      credit,
      contacts,
      deals,
      quotations,
      orders: orders.map((o) => ({
        id: o.id,
        orderNumber: o.order_number,
        status: o.status,
        currency: o.currency.trim(),
        grandTotal: o.grand_total,
        placedAt: toIso(o.placed_at),
      })),
      activities,
    };
  });
}
