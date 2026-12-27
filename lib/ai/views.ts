/**
 * The only relations the Copilot may read, and who may read them. Mirrors migration 20251227000026
 * (app.ai_role_views and the view definitions); Postgres enforces the matrix again. tenant_id is
 * deliberately absent: a query that names it is rejected. Pure and client-safe.
 */
import type { AiAllowlistedView } from "../../adapters/ai/types.ts";
import type { MembershipRole } from "../../types/index.ts";

export type AiColumnKind = "text" | "number" | "money" | "percent" | "date" | "boolean" | "id";
export type AiViewDef = { description: string; columns: Readonly<Record<string, readonly [AiColumnKind, string]>> };

export const AI_VIEWS: Readonly<Record<AiAllowlistedView, AiViewDef>> = {
  v_sku_profitability: {
    description: "One row per SKU: single items and products made from items. Last 30 days of sales, in the workspace base currency.",
    columns: {
      product_id: ["id", "product"], sku: ["text", "SKU code"], name: ["text", "product name"],
      cost_price: ["money", "full unit cost: purchase cost plus extra costs; products made from items add up those items"], selling_price: ["money", "list price"],
      margin_pct: ["percent", "list-price margin before freight"], is_bundle: ["boolean", "true for a product made from items"], currency: ["text", "base currency"],
      units_sold_30d: ["number", "units sold less returns"], revenue_30d: ["money", "net of tax, discount and returns"], cogs_30d: ["money", "cost of units sold"],
      freight_30d: ["money", "courier charges allocated to the SKU"], net_profit_30d: ["money", "revenue less cost less freight; null when cost is unknown"],
      net_margin_pct_30d: ["percent", "net profit / revenue"],
    },
  },
  v_channel_rto_metrics: {
    description: "One row per sales channel, all time. RTO = return to origin.",
    columns: {
      channel: ["text", "sales channel"], rto_count: ["number", "orders returned to origin"], order_count: ["number", "all orders"],
      rto_rate_pct: ["percent", "rto_count / order_count"], delivered_count: ["number", "delivered orders"], cancelled_count: ["number", "cancelled orders"],
    },
  },
  v_inventory_velocity: {
    description: "One row per stock-holding SKU (products made from items hold no stock; their items include that demand). Quantities only.",
    columns: {
      product_id: ["id", "product"], sku: ["text", "SKU code"], name: ["text", "product name"],
      units_out_30d_hint: ["number", "all outbound units, including transfers and adjustments"], last_movement_at: ["date", "latest stock movement"],
      units_sold_30d: ["number", "units sold in 30 days"], units_sold_90d: ["number", "units sold in 90 days"], units_purchased_30d: ["number", "units received from suppliers in 30 days"],
      available_qty: ["number", "sellable stock"], reserved_qty: ["number", "stock held for open orders"], avg_daily_units_30d: ["number", "average daily sales"],
      days_of_cover: ["number", "days until sellable stock runs out; null when nothing sold"],
    },
  },
  v_b2b_receivables_aging: {
    description: "One row per unpaid B2B tax invoice. Amounts are in the invoice currency: never add different currencies together.",
    columns: {
      invoice_id: ["id", "invoice"], invoice_number: ["text", "invoice number"], grand_total: ["money", "invoice total"], status: ["text", "issued or partially_paid"],
      created_at: ["date", "invoice created"], age_days: ["number", "days since created"], b2b_account_id: ["id", "account"], currency: ["text", "invoice currency"],
      balance_due: ["money", "still unpaid"], due_date: ["date", "due date"], days_overdue: ["number", "0 when not overdue"], account_name: ["text", "customer"],
      aging_bucket: ["text", "current, 1-30, 31-60, 61-90 or 90+"],
    },
  },
  v_freight_variances: {
    description: "One row per booked shipment: billed against booked freight, weight and cash on delivery.",
    columns: {
      shipment_id: ["id", "shipment"], carrier: ["text", "courier"], billed_amount: ["money", "courier bill"], expected_amount: ["money", "booked rate"],
      variance: ["money", "billed less expected"], variance_pct: ["percent", "variance / expected"], status: ["text", "quoted (not billed yet), open, disputed or resolved"], currency: ["text", "bill currency"],
      quoted_weight_kg: ["number", "booked weight"], billed_weight_kg: ["number", "billed weight"], weight_variance_kg: ["number", "billed less booked weight"],
      cod_expected_amount: ["money", "cash to collect"], cod_remitted_amount: ["money", "cash received"], cod_remittance_status: ["text", "cash status"],
      cod_remitted_at: ["date", "cash received on"], billed_at: ["date", "billed on"], resolution: ["text", "dispute outcome"], credit_amount: ["money", "credit received"],
    },
  },
  v_crm_quote_funnel: {
    description: "One row per quotation status. Values are in the workspace base currency.",
    columns: {
      status: ["text", "draft, pending_margin_approval, approved, sent, revision_requested, accepted, converted or cancelled"], quote_count: ["number", "quotes"],
      pipeline_value: ["money", "total value"], expired_count: ["number", "sent quotes past expiry"], expiring_7d_count: ["number", "sent quotes expiring in 7 days"],
      expiring_7d_value: ["money", "their value"],
    },
  },
};

export const AI_VIEW_NAMES = Object.keys(AI_VIEWS) as AiAllowlistedView[];

const NON_COST: readonly AiAllowlistedView[] = ["v_channel_rto_metrics", "v_inventory_velocity"];
const ROLE_VIEWS: Readonly<Record<MembershipRole, readonly AiAllowlistedView[]>> = {
  tenant_admin: AI_VIEW_NAMES,
  operations_manager: AI_VIEW_NAMES,
  sales_rep: ["v_b2b_receivables_aging", "v_crm_quote_funnel"],
  warehouse_staff: NON_COST,
  viewer: NON_COST,
};

export function aiRoleViews(role: MembershipRole): readonly AiAllowlistedView[] {
  return ROLE_VIEWS[role] ?? [];
}

export function isAiView(name: string): name is AiAllowlistedView {
  return Object.prototype.hasOwnProperty.call(AI_VIEWS, name);
}

/** Schema text for the model: only what this role may query. */
export function describeViews(views: readonly AiAllowlistedView[]): string {
  return views
    .map((v) => `${v}: ${AI_VIEWS[v].description}\n${Object.entries(AI_VIEWS[v].columns).map(([c, [kind, note]]) => `  - ${c} (${kind}): ${note}`).join("\n")}`)
    .join("\n\n");
}
