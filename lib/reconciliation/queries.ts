import "server-only";

import { sql, type SQL } from "drizzle-orm";

import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { withOrdersRead } from "@/lib/orders/queries";
import { flagIs, oneOf, textKey } from "@/lib/search/compile";
import { defineList, requestFromParams, searchRows, searchRowsIn } from "@/lib/search/engine";

import type {
  FreightReport,
  FreightSummary,
  FreightRow,
  Page,
  RiskSettings,
  SettlementDetail,
  SettlementFlag,
  SettlementLineDto,
  SettlementListItem,
} from "./dto";
import type { FilterInput } from "@/lib/filter-input";
import { freightFiltersSchema, settlementFiltersSchema } from "./schemas";
import type { SettlementLineType } from "./settlement-math";

/** Reconciliation reads: tenant_admin / operations_manager only (withOrdersRead check + restrictive RLS). */
const windowSql = (p: { page: number; pageSize: number }): SQL => sql`limit ${p.pageSize} offset ${(p.page - 1) * p.pageSize}`;

type SettlementRow = {
  id: string; channel: string; settlement_ref: string; period_start: string; period_end: string; currency: string; status: SettlementListItem["status"];
  source: SettlementListItem["source"]; line_count: number; flagged_count: number; gross: string; commission: string; fees: string; shipping: string;
  returns: string; tax: string; other: string; expected: string; actual: string | null; variance: string | null; commission_variance: string;
  review_note: string | null; created_at: DbTimestamp; updated_at: DbTimestamp;
};
const SETTLEMENT_COLUMNS = sql`
  s.id, s.channel, s.settlement_ref, s.period_start::text as period_start, s.period_end::text as period_end, s.currency::text as currency, s.status, s.source,
  s.line_count, s.flagged_count, s.gross_sales::text as gross, s.commission::text as commission, s.platform_fees::text as fees,
  s.shipping_charges::text as shipping, s.return_deductions::text as returns, s.tax_withheld::text as tax, s.other_adjustments::text as other,
  s.expected_payout::text as expected, s.actual_payout::text as actual, s.payout_variance::text as variance,
  s.commission_variance::text as commission_variance, s.review_note, s.created_at, s.updated_at`;
const toSettlement = (r: SettlementRow): SettlementListItem => ({
  id: r.id, channel: r.channel, settlementRef: r.settlement_ref, periodStart: r.period_start, periodEnd: r.period_end, currency: r.currency, status: r.status,
  source: r.source, lineCount: r.line_count, flaggedCount: r.flagged_count,
  totals: {
    grossSales: r.gross, commission: r.commission, platformFees: r.fees, shippingCharges: r.shipping, returnDeductions: r.returns, taxWithheld: r.tax,
    otherAdjustments: r.other, expectedPayout: r.expected, actualPayout: r.actual, payoutVariance: r.variance, commissionVariance: r.commission_variance,
  },
  reviewNote: r.review_note, createdAt: toIso(r.created_at), updatedAt: toIso(r.updated_at),
});

export const SETTLEMENT_LIST = defineList("reconciliation", "settlements", {
  read: (fn) => withOrdersRead("reconciliation.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`select ${SETTLEMENT_COLUMNS} from public.marketplace_settlements s`,
  toDto: (r: SettlementRow) => toSettlement(r),
  binding: {
    from: sql`public.marketplace_settlements s`,
    root: sql`s`,
    base: sql`true`,
    q: (like) => sql`s.settlement_ref ilike ${like}`,
    filters: { status: oneOf(sql`s.status`), channel: oneOf(sql`s.channel`), flagged: flagIs(sql`s.flagged_count > 0`), periodEnd: { on: sql`s.period_end` } },
    fields: {
      settlementRef: sql`s.settlement_ref`,
      periodEnd: { on: sql`s.period_end` },
      expectedPayout: sql`s.expected_payout`,
      payoutVariance: sql`s.payout_variance`,
    },
    groups: {
      status: { key: sql`s.status` },
      channel: { key: sql`s.channel` },
      currency: { key: sql`s.currency`, label: sql`s.currency::text` },
      periodEnd: { on: sql`s.period_end` },
    },
    sorts: { periodEnd: sql`s.period_end`, settlementRef: sql`s.settlement_ref`, expectedPayout: sql`s.expected_payout` },
    tie: sql`s.created_at desc, s.id`,
    money: { amount: sql`s.expected_payout`, currency: sql`s.currency` },
  },
});

/** For the channel filter: the ones that have settlements. */
export function listSettlementChannels(): Promise<string[]> {
  return SETTLEMENT_LIST.read(async (tx) => {
    const rows = await tx.execute<{ channel: string }>(sql`select distinct s.channel from public.marketplace_settlements s order by 1`);
    return rows.map((r) => r.channel);
  });
}

export async function listSettlements(filters: FilterInput<typeof settlementFiltersSchema> = {}): Promise<Page<SettlementListItem>> {
  const { total, ...page } = await searchRows(SETTLEMENT_LIST, requestFromParams(SETTLEMENT_LIST, settlementFiltersSchema.parse(filters)));
  return { ...page, totalRows: total };
}

type LineRow = {
  line_no: number; line_type: SettlementLineType; external_order_id: string | null; order_id: string | null; gross: string; commission: string; fee: string;
  shipping: string; returns: string; tax: string; other: string; net: string; expected: string | null; erp_gross: string | null; flags: SettlementFlag[];
  total_rows: string;
};

/** Also used by the CSV export (inside its own guarded transaction). */
export async function loadSettlementLines(tx: DbTx, settlementId: string, page: SQL, flaggedOnly = false): Promise<{ rows: SettlementLineDto[]; totalRows: number }> {
  const rows = await tx.execute<LineRow>(sql`
    select l.line_no, l.line_type, l.external_order_id, l.order_id, l.gross_amount::text as gross, l.commission::text as commission,
      l.platform_fee::text as fee, l.shipping_charge::text as shipping, l.return_deduction::text as returns, l.tax_withheld::text as tax,
      l.other_adjustment::text as other, l.net_amount::text as net, l.expected_commission::text as expected, l.erp_gross::text as erp_gross,
      to_jsonb(l.flags) as flags, count(*) over () as total_rows
    from public.marketplace_settlement_lines l where l.settlement_id = ${settlementId}::uuid ${flaggedOnly ? sql`and cardinality(l.flags) > 0` : sql``}
    order by l.line_no ${page}`);
  return {
    totalRows: Number(rows[0]?.total_rows ?? 0),
    rows: rows.map((l) => ({
      lineNo: l.line_no, lineType: l.line_type, externalOrderId: l.external_order_id, orderId: l.order_id, grossAmount: l.gross, commission: l.commission,
      platformFee: l.fee, shippingCharge: l.shipping, returnDeduction: l.returns, taxWithheld: l.tax, otherAdjustment: l.other, netAmount: l.net,
      expectedCommission: l.expected, erpGross: l.erp_gross, flags: l.flags,
    })),
  };
}

export async function loadSettlement(tx: DbTx, settlementId: string): Promise<SettlementListItem | null> {
  const rows = await tx.execute<SettlementRow>(sql`select ${SETTLEMENT_COLUMNS} from public.marketplace_settlements s where s.id = ${settlementId}::uuid`);
  return rows[0] ? toSettlement(rows[0]) : null;
}

export async function getSettlement(
  settlementId: string,
  opts: { page?: number; pageSize?: number; flaggedOnly?: boolean } = {}
): Promise<SettlementDetail | null> {
  const p = settlementFiltersSchema.parse({ page: opts.page ?? 1, pageSize: opts.pageSize ?? 50 });
  return withOrdersRead("reconciliation.view", async (tx) => {
    const head = await loadSettlement(tx, settlementId);
    if (!head) return null;
    const lines = await loadSettlementLines(tx, settlementId, windowSql(p), opts.flaggedOnly);
    return { ...head, lines: { ...lines, page: p.page, pageSize: p.pageSize } };
  });
}

type FreightDbRow = {
  id: string; shipment_id: string; order_id: string | null; order_number: string | null; awb: string | null; carrier: string | null; sandbox: boolean;
  status: FreightRow["status"]; currency: string | null; expected: string | null; billed: string | null; variance: string | null; quoted_kg: string | null;
  billed_kg: string | null; weight_variance: string | null; bill_reference: string | null; bill_source: FreightRow["billSource"]; billed_at: DbTimestamp | null;
  cod_expected: string; cod_remitted: string | null; cod_status: FreightRow["codRemittanceStatus"]; cod_remitted_at: string | null; dispute_reason: string | null;
  disputed_at: DbTimestamp | null; resolved_at: DbTimestamp | null; resolution: FreightRow["resolution"]; resolution_note: string | null; credit: string | null;
  updated_at: DbTimestamp;
};
const FREIGHT_FROM = sql`
  public.freight_reconciliation fr join public.shipments s on s.id = fr.shipment_id left join public.orders o on o.id = s.order_id`;
const FREIGHT_SELECT = sql`
  select fr.id, fr.shipment_id, s.order_id, o.order_number, s.awb, coalesce(s.carrier, s.provider) as carrier, s.sandbox, fr.status,
    fr.currency::text as currency, fr.expected_amount::text as expected, fr.billed_amount::text as billed, fr.variance::text as variance,
    fr.quoted_weight_kg::text as quoted_kg, fr.billed_weight_kg::text as billed_kg, fr.weight_variance_kg::text as weight_variance, fr.bill_reference,
    fr.bill_source, fr.billed_at, fr.cod_expected_amount::text as cod_expected, fr.cod_remitted_amount::text as cod_remitted,
    fr.cod_remittance_status as cod_status, fr.cod_remitted_at::text as cod_remitted_at, fr.dispute_reason, fr.disputed_at, fr.resolved_at,
    fr.resolution, fr.resolution_note, fr.credit_amount::text as credit, fr.updated_at
  from ${FREIGHT_FROM}`;
const toFreightRow = (r: FreightDbRow): FreightRow => ({
  id: r.id, shipmentId: r.shipment_id, orderId: r.order_id, orderNumber: r.order_number, awb: r.awb, carrier: r.carrier, sandbox: r.sandbox,
  status: r.status, currency: r.currency, expectedAmount: r.expected, billedAmount: r.billed, variance: r.variance, quotedWeightKg: r.quoted_kg,
  billedWeightKg: r.billed_kg, weightVarianceKg: r.weight_variance, billReference: r.bill_reference, billSource: r.bill_source,
  billedAt: toIso(r.billed_at), codExpectedAmount: r.cod_expected, codRemittedAmount: r.cod_remitted, codRemittanceStatus: r.cod_status,
  codRemittedAt: r.cod_remitted_at, disputeReason: r.dispute_reason, disputedAt: toIso(r.disputed_at), resolvedAt: toIso(r.resolved_at),
  resolution: r.resolution, resolutionNote: r.resolution_note, creditAmount: r.credit, updatedAt: toIso(r.updated_at),
});

export const FREIGHT_LIST = defineList("reconciliation", "freight", {
  read: (fn) => withOrdersRead("reconciliation.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => FREIGHT_SELECT,
  toDto: (r: FreightDbRow) => toFreightRow(r),
  binding: {
    from: FREIGHT_FROM,
    root: sql`fr`,
    base: sql`fr.status <> 'void'`,
    q: (like) => sql`s.awb ilike ${like} or o.order_number ilike ${like} or fr.bill_reference ilike ${like}`,
    filters: {
      status: oneOf(sql`fr.status`),
      cod: oneOf(sql`fr.cod_remittance_status`),
      overchargedOnly: flagIs(sql`(fr.variance > 0 or fr.weight_variance_kg > 0)`),
      billedDate: { at: sql`fr.billed_at` },
    },
    fields: {
      awb: sql`s.awb`,
      orderNumber: sql`o.order_number`,
      carrier: sql`coalesce(s.carrier, s.provider)`,
      billReference: sql`fr.bill_reference`,
      billedAmount: sql`fr.billed_amount`,
      variance: sql`fr.variance`,
      billedAt: { at: sql`fr.billed_at` },
    },
    groups: {
      status: { key: sql`fr.status` },
      cod: { key: sql`fr.cod_remittance_status` },
      carrier: { key: textKey(sql`coalesce(s.carrier, s.provider)`), label: sql`btrim(coalesce(s.carrier, s.provider))` },
      currency: { key: sql`fr.currency`, label: sql`fr.currency::text` },
      billedDate: { at: sql`fr.billed_at` },
    },
    sorts: { updatedAt: sql`fr.updated_at`, awb: sql`s.awb`, billedAmount: sql`fr.billed_amount`, variance: sql`fr.variance` },
    tie: sql`fr.id`,
    money: { amount: sql`coalesce(fr.billed_amount, 0)`, currency: sql`fr.currency` },
  },
});

async function freightSummary(tx: DbTx): Promise<FreightSummary> {
  const counts = await tx.execute<{ open: number; disputed: number }>(sql`
    select count(*) filter (where status = 'open')::int as open, count(*) filter (where status = 'disputed')::int as disputed from public.freight_reconciliation`);
  const sums = await tx.execute<{ currency: string; expected: string; billed: string; overcharged: string; credited: string; cod: string }>(sql`
    select fr.currency::text as currency, coalesce(sum(fr.expected_amount) filter (where fr.billed_amount is not null), 0)::text as expected,
      coalesce(sum(fr.billed_amount), 0)::text as billed, coalesce(sum(greatest(fr.variance, 0)), 0)::text as overcharged,
      coalesce(sum(fr.credit_amount), 0)::text as credited,
      coalesce(sum(greatest(fr.cod_expected_amount - coalesce(fr.cod_remitted_amount, 0), 0)), 0)::text as cod
    from public.freight_reconciliation fr where fr.status <> 'void' and fr.currency is not null group by fr.currency order by fr.currency`);
  return {
    open: counts[0]?.open ?? 0,
    disputed: counts[0]?.disputed ?? 0,
    byCurrency: sums.map((r) => ({
      currency: r.currency, expected: r.expected, billed: r.billed, overcharged: r.overcharged, credited: r.credited, codOutstanding: r.cod,
    })),
  };
}

/** Totals of the whole workspace, whatever the list below them is filtered by. */
export function getFreightSummary(): Promise<FreightSummary> {
  return FREIGHT_LIST.read((tx) => freightSummary(tx));
}

/** One row by id: it may be on another page or inside a group. */
export function getFreightRow(id: string): Promise<FreightRow | null> {
  return FREIGHT_LIST.read(async (tx) => {
    const rows = await tx.execute<FreightDbRow>(sql`${FREIGHT_SELECT} where ${FREIGHT_LIST.binding.base} and fr.id = ${id}::uuid`);
    return rows[0] ? toFreightRow(rows[0]) : null;
  });
}

export async function getFreightReport(filters: FilterInput<typeof freightFiltersSchema> = {}): Promise<FreightReport> {
  const f = freightFiltersSchema.parse(filters);
  return FREIGHT_LIST.read(async (tx, role) => {
    const summary = await freightSummary(tx);
    const page = await searchRowsIn(tx, FREIGHT_LIST, requestFromParams(FREIGHT_LIST, f), role);
    return { summary, page: { totalRows: page.total, page: page.page, pageSize: page.pageSize, rows: page.rows } };
  });
}

/** Defaults mirror the public.risk_settings column defaults; a row exists after the first scan or save. */
export async function getRiskSettings(): Promise<RiskSettings> {
  return withOrdersRead("risk.view", async (tx) => {
    const rows = await tx.execute<{
      enabled: boolean; dead_stock_days: number; overdue_grace_days: number; weight_variance_pct: number; weight_min_shipments: number;
      sync_failure_threshold: number; last_scan_at: DbTimestamp | null;
    }>(sql`
      select enabled, dead_stock_days, overdue_grace_days, weight_variance_pct, weight_min_shipments, sync_failure_threshold, last_scan_at
      from public.risk_settings`);
    const r = rows[0];
    return {
      enabled: r?.enabled ?? true, deadStockDays: r?.dead_stock_days ?? 60, overdueGraceDays: r?.overdue_grace_days ?? 0,
      weightVariancePct: r?.weight_variance_pct ?? 10, weightMinShipments: r?.weight_min_shipments ?? 3, syncFailureThreshold: r?.sync_failure_threshold ?? 3,
      lastScanAt: toIso(r?.last_scan_at ?? null),
    };
  });
}
