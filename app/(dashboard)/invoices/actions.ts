"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/rbac";
import { CATALOG_WRITERS, invalidInput, requireRoleLocked, StaleRecordError } from "@/lib/catalog/action-helpers";
import { withTenant } from "@/lib/db";
import type { ActionResultWith } from "@/lib/db/errors";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { ordersFailure } from "@/lib/orders/action-helpers";
import type { EwayBillDetailsDto } from "@/lib/orders/dto";
import { ewayDetails } from "@/lib/orders/queries";
import {
  creditNoteSchema,
  documentSeriesSchema,
  ewayBillDetailsSchema,
  exchangeRateSchema,
  fiscalYearPrefixesSchema,
  invoiceIssueSchema,
  invoiceVoidSchema,
  paymentRecordSchema,
} from "@/lib/orders/schemas";

function revalidateInvoices(): void {
  revalidatePath("/invoices");
  revalidatePath("/orders");
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
}

export type InvoiceIssueResult = {
  invoiceId: string;
  invoiceNumber: string;
  creditOverridden: boolean;
  replayed: boolean;
};

/**
 * Proforma / delivery challan / tax invoice from an ERP order. The RPC checks the B2B credit
 * limit under an advisory lock; `overrideCredit` issues anyway and is audited separately.
 */
export async function issueInvoiceAction(
  input: z.input<typeof invoiceIssueSchema>
): Promise<ActionResultWith<InvoiceIssueResult>> {
  const guard = await guardTenantAction("invoices.manage", "invoices.issue");
  if (!guard.ok) return guard.failure;
  const parsed = invoiceIssueSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{
        invoice_id: string;
        invoice_number: string;
        credit_overridden: boolean;
        replayed: boolean;
      }>(sql`
        select * from app.rpc_invoice_issue(
          ${v.orderId}::uuid, ${v.documentType}, ${v.dueDate}::date, ${v.overrideCredit}, ${v.notes}, ${v.idempotencyKey}
        )
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_invoice_issue returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.invoiceIssued,
          entityType: "invoice",
          entityId: row.invoice_id,
          summary: `${v.documentType} ${row.invoice_number} issued`,
          metadata: { order_id: v.orderId, document_type: v.documentType, invoice_number: row.invoice_number },
        });
        if (row.credit_overridden) {
          await logAction(tx, {
            action: AUDIT_ACTIONS.invoiceCreditOverride,
            entityType: "invoice",
            entityId: row.invoice_id,
            summary: `Credit limit overridden for ${row.invoice_number}`,
            metadata: { order_id: v.orderId },
          });
        }
      }
      return {
        invoiceId: row.invoice_id,
        invoiceNumber: row.invoice_number,
        creditOverridden: row.credit_overridden,
        replayed: row.replayed,
      };
    });
    revalidateInvoices();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "invoices-issue");
  }
}

export async function voidInvoiceAction(
  input: z.input<typeof invoiceVoidSchema>
): Promise<ActionResultWith<{ invoiceId: string; replayed: boolean }>> {
  const guard = await guardTenantAction("invoices.manage", "invoices.void");
  if (!guard.ok) return guard.failure;
  const parsed = invoiceVoidSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ invoice_id: string; replayed: boolean }>(sql`
        select * from app.rpc_invoice_void(${v.invoiceId}::uuid, ${v.reason}, ${v.idempotencyKey})
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_invoice_void returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.invoiceVoided,
          entityType: "invoice",
          entityId: row.invoice_id,
          summary: "Invoice voided",
          before: { status: "issued" },
          after: { status: "void" },
          metadata: { reason: v.reason },
        });
      }
      return { invoiceId: row.invoice_id, replayed: row.replayed };
    });
    revalidateInvoices();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "invoices-void");
  }
}

export type CreditNoteResult = { creditNoteId: string; creditNumber: string; amount: string; refundAmount: string; replayed: boolean };

export async function issueCreditNoteAction(
  input: z.input<typeof creditNoteSchema>
): Promise<ActionResultWith<CreditNoteResult>> {
  const guard = await guardTenantAction("invoices.manage", "invoices.credit_note");
  if (!guard.ok) return guard.failure;
  const parsed = creditNoteSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const lines = v.lines.map((l) => ({ invoice_item_id: l.invoiceItemId, quantity: l.quantity }));
      const rows = await tx.execute<{ credit_note_id: string; credit_number: string; amount: string; refund_amount: string; replayed: boolean }>(sql`
        select * from app.rpc_credit_note_issue(
          ${v.invoiceId}::uuid, ${JSON.stringify(lines)}::jsonb, ${v.reason}, ${v.restockCondition}, ${v.idempotencyKey},
          ${v.refundRegisterId}::uuid
        )
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_credit_note_issue returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.invoiceCreditNote,
          entityType: "invoice",
          entityId: v.invoiceId,
          summary: `Credit note ${row.credit_number} issued`,
          metadata: {
            credit_note_id: row.credit_note_id,
            credit_number: row.credit_number,
            amount: String(row.amount),
            cash_refund: String(row.refund_amount),
            refund_register_id: v.refundRegisterId,
            lines: lines.length,
            restock_condition: v.restockCondition,
            reason: v.reason,
          },
        });
      }
      return {
        creditNoteId: row.credit_note_id,
        creditNumber: row.credit_number,
        amount: String(row.amount),
        refundAmount: String(row.refund_amount),
        replayed: row.replayed,
      };
    });
    revalidateInvoices();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "invoices-credit-note");
  }
}

export type PaymentResult = { paymentId: string; receiptNumber: string; invoiceStatus: string; replayed: boolean };

/** Full or partial payment against an issued invoice (overpayment is refused by the RPC). */
export async function recordPaymentAction(
  input: z.input<typeof paymentRecordSchema>
): Promise<ActionResultWith<PaymentResult>> {
  const guard = await guardTenantAction("invoices.manage", "invoices.payment");
  if (!guard.ok) return guard.failure;
  const parsed = paymentRecordSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ payment_id: string; receipt_number: string; invoice_status: string; replayed: boolean }>(sql`
        select * from app.rpc_payment_record(
          ${v.invoiceId}::uuid, ${v.method}, ${v.amount}::numeric, ${v.reference}, null, ${v.idempotencyKey}
        )
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_payment_record returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.paymentRecorded,
          entityType: "invoice",
          entityId: v.invoiceId,
          summary: `Payment ${row.receipt_number} recorded (${v.method})`,
          metadata: {
            payment_id: row.payment_id,
            receipt_number: row.receipt_number,
            method: v.method,
            amount: v.amount,
            invoice_status: row.invoice_status,
          },
        });
      }
      return {
        paymentId: row.payment_id,
        receiptNumber: row.receipt_number,
        invoiceStatus: row.invoice_status,
        replayed: row.replayed,
      };
    });
    revalidateInvoices();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "invoices-payment");
  }
}

/** Prefix / padding of a numbering series (tenant_admin). Counters are never reset. */
export async function setDocumentSeriesAction(
  input: z.input<typeof documentSeriesSchema>
): Promise<ActionResultWith<{ seriesKey: string }>> {
  const guard = await guardTenantAction("invoices.series", "invoices.series.update");
  if (!guard.ok) return guard.failure;
  const parsed = documentSeriesSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ old_prefix: string | null; old_padding: number | null }>(sql`
        select * from app.rpc_document_series_set(${v.seriesKey}, ${v.prefix}, ${v.padding}::int)
      `);
      const before = rows[0];
      if (v.expectedPrefix !== undefined && before?.old_prefix !== v.expectedPrefix) throw new StaleRecordError();
      await logAction(tx, {
        action: AUDIT_ACTIONS.documentSeriesUpdated,
        entityType: "document_series",
        entityId: v.seriesKey,
        summary: `Series ${v.seriesKey} -> ${v.prefix}`,
        before: before ? { prefix: before.old_prefix, padding: before.old_padding } : null,
        after: { prefix: v.prefix, padding: v.padding },
      });
    });
    revalidatePath("/settings");
    return { ok: true, data: { seriesKey: v.seriesKey } };
  } catch (err) {
    return ordersFailure(err, "invoices-series");
  }
}

/**
 * 1 April: confirms (or changes) the prefixes of the invoice and credit-note series for one Indian financial year, which
 * clears the reminder. A change made before 1 April waits for the first document of the new year.
 */
export async function confirmFiscalYearPrefixesAction(
  input: z.input<typeof fiscalYearPrefixesSchema>
): Promise<ActionResultWith<{ fiscalYear: string; series: { seriesKey: string; prefix: string; effectiveFrom: string | null }[] }>> {
  const guard = await guardTenantAction("invoices.fy_confirm", "invoices.series.fy_confirm");
  if (!guard.ok) return guard.failure;
  const parsed = fiscalYearPrefixesSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const series = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const payload = v.series.map((s) => ({ series_key: s.seriesKey, prefix: s.prefix }));
      const rows = await tx.execute<{ series_key: string; old_prefix: string; new_prefix: string; effective_from: DbTimestamp | null }>(sql`
        select * from app.rpc_fy_prefixes_confirm(${v.fiscalYear}, ${JSON.stringify(payload)}::jsonb)
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.documentSeriesFyConfirmed,
        entityType: "document_series",
        entityId: v.fiscalYear,
        summary: `Prefixes confirmed for ${v.fiscalYear}`,
        before: Object.fromEntries(rows.map((r) => [r.series_key, r.old_prefix])),
        after: Object.fromEntries(rows.map((r) => [r.series_key, r.new_prefix])),
        metadata: { fiscal_year: v.fiscalYear, effective_from: toIso(rows[0]?.effective_from ?? null) },
      });
      return rows.map((r) => ({ seriesKey: r.series_key, prefix: r.new_prefix, effectiveFrom: toIso(r.effective_from) }));
    });
    revalidateInvoices();
    revalidatePath("/settings");
    return { ok: true, data: { fiscalYear: v.fiscalYear, series } };
  } catch (err) {
    return ordersFailure(err, "invoices-fy-confirm");
  }
}

/**
 * Saves every e-way bill transport field of one invoice or challan. Open to warehouse_staff, who cannot read invoices: the
 * RPC returns transport fields only, never an amount. Managers and the warehouse edit the same fields, so a form opened
 * before somebody else's save is refused (the error rolls the update back).
 */
export async function updateEwayBillDetailsAction(
  input: z.input<typeof ewayBillDetailsSchema>
): Promise<ActionResultWith<{ invoiceId: string; details: EwayBillDetailsDto }>> {
  const guard = await guardTenantAction("invoices.eway", "invoices.eway.update");
  if (!guard.ok) return guard.failure;
  const parsed = ewayBillDetailsSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const saved = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["invoices.eway"]);
      const details = {
        transport_mode: v.transportMode,
        distance_km: v.distanceKm,
        vehicle_number: v.vehicleNumber,
        vehicle_type: v.vehicleType,
        transporter_id: v.transporterId,
        transporter_name: v.transporterName,
        transporter_doc_no: v.transporterDocNo,
        transporter_doc_date: v.transporterDocDate,
        eway_bill_no: v.ewayBillNo,
        eway_bill_generated_at: v.ewayBillGeneratedAt,
      };
      const rows = await tx.execute<{ invoice_number: string; before: Record<string, unknown>; after: Record<string, unknown> }>(sql`
        select * from app.rpc_eway_bill_details_set(${v.invoiceId}::uuid, ${JSON.stringify(details)}::jsonb)
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_eway_bill_details_set returned no row");
      if (v.expected) {
        const before = ewayDetails(row.before);
        const expected = v.expected;
        if ((Object.keys(before) as (keyof EwayBillDetailsDto)[]).some((k) => before[k] !== expected[k])) throw new StaleRecordError();
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.ewayBillUpdated,
        entityType: "invoice",
        entityId: v.invoiceId,
        summary: `E-way bill details of ${row.invoice_number} saved`,
        before: row.before,
        after: row.after,
      });
      return ewayDetails(row.after);
    });
    revalidatePath("/invoices");
    revalidatePath("/orders");
    return { ok: true, data: { invoiceId: v.invoiceId, details: saved } };
  } catch (err) {
    return ordersFailure(err, "invoices-eway");
  }
}

/**
 * Manual FX rate (append-only; documents lock the latest rate when they are finalised).
 * Live rate feeds arrive with Phase 8 billing / FX providers.
 */
export async function createExchangeRateAction(
  input: z.input<typeof exchangeRateSchema>
): Promise<ActionResultWith<{ id: string }>> {
  const guard = await guardTenantAction("fx.manage", "fx.rate.create");
  if (!guard.ok) return guard.failure;
  const parsed = exchangeRateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const id = randomUUID();
      await tx.execute(sql`
        insert into public.exchange_rates (id, tenant_id, base_currency, quote_currency, rate, source)
        values (${id}::uuid, app.current_tenant_id(), ${v.baseCurrency}, ${v.quoteCurrency}, ${v.rate}::numeric, 'manual')
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.exchangeRateCreated,
        entityType: "exchange_rate",
        entityId: id,
        summary: `FX ${v.baseCurrency}/${v.quoteCurrency} = ${v.rate}`,
        after: { base_currency: v.baseCurrency, quote_currency: v.quoteCurrency, rate: v.rate },
      });
      return { id };
    });
    revalidatePath("/settings");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "fx-rate-create");
  }
}
