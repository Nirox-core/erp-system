"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { invalid, phase8Failure } from "@/lib/procurement/action-helpers";
import type { CsvRejection, FreightRecordResult, RiskScanResult, SettlementImportResult } from "@/lib/reconciliation/dto";
import { parseFreightCsv, type FreightBillRow } from "@/lib/reconciliation/freight-csv";
import { simulateCarrierBills } from "@/lib/reconciliation/freight-sandbox";
import {
  csvImportKeySchema,
  freightBillSchema,
  freightReviewSchema,
  riskSettingsSchema,
  settlementImportSchema,
  settlementReviewSchema,
  settlementSandboxSchema,
} from "@/lib/reconciliation/schemas";
import { parseSettlementCsv } from "@/lib/reconciliation/settlement-csv";
import type { SettlementLine } from "@/lib/reconciliation/settlement-math";
import { generateSandboxSettlement } from "@/lib/reconciliation/settlement-sandbox";
import { readCsvUpload } from "@/lib/reconciliation/upload";

/**
 * Reconciliation and risk actions (tenant_admin / operations_manager). The RPCs recompute every
 * total, variance and flag from the submitted lines; nothing derived is accepted from the client.
 */
function refresh(): void {
  revalidatePath("/reconciliation", "layout");
}

type SettlementHeader = { channel: string; settlementRef: string; periodStart: string; periodEnd: string; idempotencyKey: string };

async function importSettlement(
  tx: DbTx,
  header: SettlementHeader,
  data: { currency: string; source: "csv" | "sandbox"; actualPayout: string | null; lines: readonly SettlementLine[] }
): Promise<SettlementImportResult> {
  const payload = {
    channel: header.channel, settlement_ref: header.settlementRef, period_start: header.periodStart, period_end: header.periodEnd, currency: data.currency,
    source: data.source, actual_payout: data.actualPayout,
    lines: data.lines.map((l) => ({
      line_type: l.lineType, external_order_id: l.externalOrderId, gross_amount: l.grossAmount, commission: l.commission, platform_fee: l.platformFee,
      shipping_charge: l.shippingCharge, return_deduction: l.returnDeduction, tax_withheld: l.taxWithheld, other_adjustment: l.otherAdjustment,
      expected_commission: l.expectedCommission,
    })),
  };
  const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_settlement_import(${JSON.stringify(payload)}::jsonb, ${header.idempotencyKey}) as r`);
  const res = rpcDto<SettlementImportResult>(rows[0]?.r, "rpc_settlement_import");
  if (!res.replayed) {
    await logAction(tx, {
      action: AUDIT_ACTIONS.settlementImported, entityType: "marketplace_settlement", entityId: res.settlementId,
      summary: `Imported ${header.channel} settlement ${header.settlementRef}`,
      after: { status: res.status, expected_payout: res.expectedPayout, ...(res.actualPayout && { actual_payout: res.actualPayout }) },
      metadata: { source: data.source, line_count: res.lineCount, flagged_count: res.flaggedCount, period_start: header.periodStart, period_end: header.periodEnd },
    });
  }
  return res;
}

/** FormData: file (.csv), channel, settlementRef, periodStart, periodEnd, currency, actualPayout?, idempotencyKey. */
export async function importSettlementCsvAction(formData: FormData): Promise<ActionResultWith<SettlementImportResult> | CsvRejection> {
  const guard = await guardTenantAction("reconciliation.manage", "reconciliation.settlement.import");
  if (!guard.ok) return guard.failure;
  const field = (k: string) => {
    const v = formData.get(k);
    return typeof v === "string" ? v : undefined;
  };
  const parsed = settlementImportSchema.safeParse({
    channel: field("channel"), settlementRef: field("settlementRef"), periodStart: field("periodStart"), periodEnd: field("periodEnd"),
    currency: field("currency"), actualPayout: field("actualPayout"), idempotencyKey: field("idempotencyKey"),
  });
  if (!parsed.success) return invalid(parsed.error);
  const file = await readCsvUpload(formData, parseSettlementCsv);
  if (!file.ok) return file;
  const v = parsed.data;
  try {
    const data = await withTenant((tx) =>
      importSettlement(tx, v, { currency: v.currency, source: "csv", actualPayout: v.actualPayout ?? null, lines: file.rows })
    );
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "reconciliation.settlement.import");
  }
}

/** Sandbox workspaces only (OM072 in SQL): a statement built from recent orders, with deliberate problems in it. */
export async function generateSandboxSettlementAction(input: z.input<typeof settlementSandboxSchema>): Promise<ActionResultWith<SettlementImportResult>> {
  const guard = await guardTenantAction("reconciliation.manage", "reconciliation.settlement.sandbox");
  if (!guard.ok) return guard.failure;
  const parsed = settlementSandboxSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const base = await tx.execute<{ currency: string | null }>(sql`select base_currency::text as currency from public.tenants`);
      const currency = base[0]?.currency;
      if (!currency) throw Object.assign(new Error("workspace has no base currency"), { code: "22023", detail: "currency" });
      const orders = await tx.execute<{ external_order_id: string; grand_total: string; returned: boolean }>(sql`
        select o.external_order_id, o.grand_total::text as grand_total, o.status = 'return_rto' as returned from public.orders o
        where o.channel = ${v.channel} and o.deleted_at is null and o.external_order_id is not null and o.grand_total > 0 and o.currency = ${currency}
          and o.status in ('shipped', 'delivered', 'return_rto')
          and coalesce(o.placed_at, o.created_at) >= ${v.periodStart}::date and coalesce(o.placed_at, o.created_at) < ${v.periodEnd}::date + 1
        order by coalesce(o.placed_at, o.created_at), o.id limit 200`);
      const batch = generateSandboxSettlement({
        channel: v.channel, settlementRef: v.settlementRef, currency,
        orders: orders.map((o) => ({ externalOrderId: o.external_order_id, grandTotal: o.grand_total, returned: o.returned })),
      });
      return importSettlement(tx, v, { currency, source: "sandbox", ...batch });
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "reconciliation.settlement.sandbox");
  }
}

export async function reviewSettlementAction(input: z.input<typeof settlementReviewSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("reconciliation.manage", "reconciliation.settlement.review");
  if (!guard.ok) return guard.failure;
  const parsed = settlementReviewSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: Record<string, string | null> }>(sql`
        select app.rpc_settlement_review(${v.settlementId}::uuid, ${v.status}, ${v.actualPayout ?? null}, ${v.note}, ${v.expectedUpdatedAt}::timestamptz) as r`);
      const r = rows[0]?.r;
      if (!r) throw new Error("rpc_settlement_review returned no result");
      await logAction(tx, {
        action: AUDIT_ACTIONS.settlementReviewed, entityType: "marketplace_settlement", entityId: v.settlementId,
        summary: `Settlement ${r.settlement_ref}: ${r.old_status} to ${r.status}`,
        before: { status: r.old_status, actual_payout: r.old_actual_payout ?? "not recorded" },
        after: { status: r.status, actual_payout: r.actual_payout ?? "not recorded" },
        metadata: { payout_variance: r.payout_variance ?? "unknown", ...(v.note && { note: v.note }) },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return phase8Failure(err, "reconciliation.settlement.review");
  }
}

// ---------------------------------------------------------------------------
// Freight and COD
// ---------------------------------------------------------------------------
async function recordFreight(tx: DbTx, rows: readonly FreightBillRow[], source: "manual" | "csv" | "sandbox", key: string): Promise<FreightRecordResult> {
  const payload = rows.map((r) => ({
    shipment_id: r.shipmentId, awb: r.awb, billed_amount: r.billedAmount, billed_weight_kg: r.billedWeightKg, bill_reference: r.billReference,
    cod_remitted_amount: r.codRemittedAmount, cod_remitted_at: r.codRemittedAt,
  }));
  const out = await tx.execute<{ r: unknown }>(sql`select app.rpc_freight_record(${JSON.stringify(payload)}::jsonb, ${source}, ${key}) as r`);
  const res = rpcDto<FreightRecordResult>(out[0]?.r, "rpc_freight_record");
  if (!res.replayed) {
    await logAction(tx, {
      action: AUDIT_ACTIONS.freightBillsRecorded, entityType: "freight_reconciliation", entityId: rows.length === 1 ? rows[0].shipmentId ?? null : null,
      summary: `Recorded ${res.updated} carrier bill${res.updated === 1 ? "" : "s"}, ${res.discrepancies} with a discrepancy`,
      metadata: { source, updated: res.updated, discrepancies: res.discrepancies },
    });
  }
  return res;
}

export async function recordFreightBillAction(input: z.input<typeof freightBillSchema>): Promise<ActionResultWith<FreightRecordResult>> {
  const guard = await guardTenantAction("reconciliation.manage", "reconciliation.freight.record");
  if (!guard.ok) return guard.failure;
  const parsed = freightBillSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const row: FreightBillRow = {
    shipmentId: v.shipmentId, billedAmount: v.billedAmount ?? undefined, billedWeightKg: v.billedWeightKg ?? undefined, billReference: v.billReference ?? undefined,
    codRemittedAmount: v.codRemittedAmount ?? undefined, codRemittedAt: v.codRemittedAt ?? undefined,
  };
  try {
    const data = await withTenant((tx) => recordFreight(tx, [row], "manual", v.idempotencyKey));
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "reconciliation.freight.record");
  }
}

/** FormData: file (.csv), idempotencyKey. All rows or none; an unknown AWB is reported as `row_N`. */
export async function importFreightCsvAction(formData: FormData): Promise<ActionResultWith<FreightRecordResult> | CsvRejection> {
  const guard = await guardTenantAction("reconciliation.manage", "reconciliation.freight.import");
  if (!guard.ok) return guard.failure;
  const key = csvImportKeySchema.safeParse({ idempotencyKey: formData.get("idempotencyKey") });
  if (!key.success) return invalid(key.error);
  const file = await readCsvUpload(formData, parseFreightCsv);
  if (!file.ok) return file;
  try {
    const data = await withTenant((tx) => recordFreight(tx, file.rows, "csv", key.data.idempotencyKey));
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "reconciliation.freight.import");
  }
}

/** Sandbox workspaces only: carrier bills for up to 100 shipments that have none yet. */
export async function simulateCarrierBillsAction(input: z.input<typeof csvImportKeySchema>): Promise<ActionResultWith<FreightRecordResult>> {
  const guard = await guardTenantAction("reconciliation.manage", "reconciliation.freight.sandbox");
  if (!guard.ok) return guard.failure;
  const parsed = csvImportKeySchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  try {
    const data = await withTenant(async (tx) => {
      const flags = await tx.execute<{ sandbox: boolean; day: string }>(sql`select sandbox_mode as sandbox, now()::date::text as day from public.tenants`);
      if (!flags[0]?.sandbox) throw Object.assign(new Error("sandbox mode is off"), { code: "OM072" });
      const rows = await tx.execute<{ shipment_id: string; currency: string; expected: string | null; quoted: string | null; cod: string }>(sql`
        select fr.shipment_id, fr.currency::text as currency, fr.expected_amount::text as expected, fr.quoted_weight_kg::text as quoted,
          fr.cod_expected_amount::text as cod
        from public.freight_reconciliation fr
        where fr.status = 'quoted' and fr.billed_amount is null and fr.currency is not null order by fr.created_at, fr.id limit 100`);
      if (rows.length === 0) return { updated: 0, discrepancies: 0, replayed: false };
      const bills = simulateCarrierBills(
        rows.map((r) => ({ shipmentId: r.shipment_id, currency: r.currency, expectedAmount: r.expected, quotedWeightKg: r.quoted, codExpected: r.cod })),
        flags[0].day
      );
      return recordFreight(tx, bills, "sandbox", parsed.data.idempotencyKey);
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "reconciliation.freight.sandbox");
  }
}

export async function reviewFreightAction(input: z.input<typeof freightReviewSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("reconciliation.manage", "reconciliation.freight.review");
  if (!guard.ok) return guard.failure;
  const parsed = freightReviewSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: Record<string, string | null> }>(sql`
        select app.rpc_freight_review(${v.reconciliationId}::uuid, ${v.action}, ${v.resolution ?? null}, ${v.creditAmount ?? null}, ${v.note},
          ${v.expectedUpdatedAt}::timestamptz) as r`);
      const r = rows[0]?.r;
      if (!r) throw new Error("rpc_freight_review returned no result");
      await logAction(tx, {
        action: v.action === "dispute" ? AUDIT_ACTIONS.freightDisputed : AUDIT_ACTIONS.freightResolved,
        entityType: "freight_reconciliation", entityId: v.reconciliationId, summary: `Carrier bill ${r.old_status} to ${r.status}`,
        before: { status: r.old_status }, after: { status: r.status },
        metadata: {
          shipment_id: r.shipment_id, variance: r.variance ?? "0", weight_variance_kg: r.weight_variance_kg ?? "0",
          ...(v.resolution && { resolution: v.resolution }), ...(r.credit_amount && { credit_amount: r.credit_amount }), ...(v.note && { note: v.note }),
        },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return phase8Failure(err, "reconciliation.freight.review");
  }
}

// ---------------------------------------------------------------------------
// Risk checks
// ---------------------------------------------------------------------------
/** Runs every check now. Alerts are deduplicated in Postgres, so repeating it does not flood anyone. */
export async function runRiskScanAction(): Promise<ActionResultWith<RiskScanResult>> {
  const guard = await guardTenantAction("risk.manage", "risk.scan");
  if (!guard.ok) return guard.failure;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_risk_scan() as r`);
      const res = rpcDto<RiskScanResult>(rows[0]?.r, "rpc_risk_scan");
      await logAction(tx, {
        action: AUDIT_ACTIONS.riskScanRun, entityType: "risk_settings", summary: `Risk scan raised ${res.raised} alert${res.raised === 1 ? "" : "s"}`,
        metadata: { ...res },
      });
      return res;
    });
    revalidatePath("/", "layout");
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "risk.scan");
  }
}

export async function saveRiskSettingsAction(input: z.input<typeof riskSettingsSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("risk.manage", "risk.settings");
  if (!guard.ok) return guard.failure;
  const parsed = riskSettingsSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const payload = {
    enabled: v.enabled, dead_stock_days: v.deadStockDays, overdue_grace_days: v.overdueGraceDays, weight_variance_pct: v.weightVariancePct,
    weight_min_shipments: v.weightMinShipments, sync_failure_threshold: v.syncFailureThreshold,
  };
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: Record<string, unknown> }>(sql`select app.rpc_risk_settings_save(${JSON.stringify(payload)}::jsonb) as r`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.riskSettingsUpdated, entityType: "risk_settings", summary: "Updated risk alert settings", before: rows[0]?.r ?? null, after: payload,
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return phase8Failure(err, "risk.settings");
  }
}
