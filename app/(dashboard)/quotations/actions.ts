"use server";

import { sql } from "drizzle-orm";
import type { z } from "zod";

import { AUDIT_ACTIONS, type AuditAction } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { can } from "@/lib/auth/rbac";
import { assertFresh, StaleRecordError } from "@/lib/catalog/action-helpers";
import { runCrmAction } from "@/lib/crm/action-helpers";
import type { QuotePreview } from "@/lib/crm/dto";
import type { MarginStatus } from "@/lib/crm/margin-core";
import { previewMargin, priceQuotation } from "@/lib/crm/pricing";
import {
  quoteConvertSchema,
  quoteMarginDecisionSchema,
  quotePreviewSchema,
  quoteSaveSchema,
  quoteSendSchema,
  quoteSettingsSchema,
  quoteSimulateSchema,
  quoteTransitionSchema,
  type QuoteTransition,
} from "@/lib/crm/schemas";
import { generateQuoteToken, quoteLinkPath } from "@/lib/crm/token";
import type { ActionResultWith } from "@/lib/db/errors";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { taxNotesForAudit } from "@/lib/orders/pricing-core";
import { prepareTaxCodeSaves } from "@/lib/orders/save-tax-codes";

const PATHS = ["/quotations", "/crm"] as const;

function one<T>(rows: readonly T[], what: string): T {
  const row = rows[0];
  if (row === undefined) throw new Error(`${what} returned no row`);
  return row;
}

/** Live pricing for the quote builder. Writes nothing; margin is filled for admin / ops only. */
export async function previewQuotationAction(input: z.input<typeof quotePreviewSchema>): Promise<ActionResultWith<QuotePreview>> {
  return runCrmAction(
    { permission: "quotes.manage", target: "quotes.preview", schema: quotePreviewSchema, input, lock: false },
    async (tx, v, role) => {
      const priced = await priceQuotation(tx, v, role);
      return { ...priced.preview, margin: can(role, "quotes.view_cost") ? await previewMargin(tx, priced) : null };
    }
  );
}

export type SavedQuote = {
  quotationId: string;
  quoteNumber: string;
  revision: number;
  status: string;
  marginStatus: MarginStatus;
  requiresMarginApproval: boolean;
  updatedAt: string;
  replayed: boolean;
};

/** Create, edit a draft, or (`revise: true`) open the next revision. Never moves stock on create. */
export async function saveQuotationAction(input: z.input<typeof quoteSaveSchema>): Promise<ActionResultWith<SavedQuote>> {
  return runCrmAction(
    { permission: "quotes.manage", target: "quotes.save", schema: quoteSaveSchema, input, revalidate: PATHS },
    async (tx, v, role) => {
      const { payload } = await priceQuotation(tx, v, role);
      const before = v.quotationId
        ? (
            await tx.execute<{ status: string; revision: number; grand_total: string }>(sql`
              select status, revision, grand_total::text as grand_total from public.quotations where id = ${v.quotationId}::uuid
            `)
          )[0]
        : undefined;
      const request = {
        ...payload,
        quotation_id: v.quotationId ?? null,
        expected_updated_at: v.expectedUpdatedAt ?? null,
        revise: v.revise,
        change_summary: v.changeSummary,
      };
      const saveTaxCodes = await prepareTaxCodeSaves(tx, role, v.lines);
      const r = one(
        await tx.execute<{
          quotation_id: string;
          quote_number: string;
          revision: number;
          status: string;
          margin_status: MarginStatus;
          requires_margin_approval: boolean;
          updated_at: DbTimestamp;
          replayed: boolean;
        }>(sql`select * from app.rpc_quote_save(${JSON.stringify(request)}::jsonb, ${v.idempotencyKey})`),
        "rpc_quote_save"
      );
      if (!r.replayed) {
        // A separate statement: one that also calls the RPC would still see the rows from before it.
        const total = one(
          await tx.execute<{ grand_total: string }>(sql`
            select grand_total::text as grand_total from public.quotations where id = ${r.quotation_id}::uuid
          `),
          "saved quotation"
        ).grand_total;
        const revised = before !== undefined && r.revision > before.revision;
        const taxNotes = taxNotesForAudit(payload.lines);
        await logAction(tx, {
          action: !v.quotationId ? AUDIT_ACTIONS.quoteCreated : revised ? AUDIT_ACTIONS.quoteRevised : AUDIT_ACTIONS.quoteUpdated,
          entityType: "quotation",
          entityId: r.quotation_id,
          summary: `Quote ${r.quote_number} ${!v.quotationId ? "created" : revised ? `revised to v${r.revision}` : "updated"}`,
          before: before && { status: before.status, revision: before.revision, grand_total: before.grand_total },
          after: { status: r.status, revision: r.revision, grand_total: total, margin_status: r.margin_status },
          ...(taxNotes.length ? { metadata: { tax_notes: taxNotes } } : {}),
        });
        await saveTaxCodes(`quote ${r.quote_number}`);
      }
      return {
        quotationId: r.quotation_id,
        quoteNumber: r.quote_number,
        revision: r.revision,
        status: r.status,
        marginStatus: r.margin_status,
        requiresMarginApproval: r.requires_margin_approval,
        updatedAt: toIso(r.updated_at),
        replayed: r.replayed,
      };
    }
  );
}

const TRANSITION_AUDIT: Record<QuoteTransition, { action: AuditAction; verb: string }> = {
  submit_margin: { action: AUDIT_ACTIONS.quoteMarginSubmitted, verb: "submitted for margin approval" },
  accept: { action: AUDIT_ACTIONS.quoteAccepted, verb: "marked accepted by staff" },
  cancel: { action: AUDIT_ACTIONS.quoteCancelled, verb: "cancelled" },
  release_stock: { action: AUDIT_ACTIONS.quoteReservationReleased, verb: "stock hold released" },
  revoke_link: { action: AUDIT_ACTIONS.quoteLinkRevoked, verb: "public link revoked" },
  delete: { action: AUDIT_ACTIONS.quoteDeleted, verb: "deleted" },
};

export async function transitionQuotationAction(
  input: z.input<typeof quoteTransitionSchema>
): Promise<ActionResultWith<{ quotationId: string; status: string; reservationState: string; updatedAt: string }>> {
  return runCrmAction(
    { permission: "quotes.manage", target: "quotes.transition", schema: quoteTransitionSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const r = one(
        await tx.execute<{
          quotation_id: string;
          quote_number: string;
          from_status: string;
          status: string;
          reservation_state: string;
          updated_at: DbTimestamp;
        }>(sql`select * from app.rpc_quote_transition(${v.quotationId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.action}, ${v.note})`),
        "rpc_quote_transition"
      );
      const audit = TRANSITION_AUDIT[v.action];
      await logAction(tx, {
        action: audit.action,
        entityType: "quotation",
        entityId: r.quotation_id,
        summary: `Quote ${r.quote_number} ${audit.verb}`,
        before: { status: r.from_status },
        after: { status: r.status, reservation_state: r.reservation_state },
        metadata: v.action === "accept" ? { recorded_by: "staff" } : {},
      });
      return {
        quotationId: r.quotation_id,
        status: r.status,
        reservationState: r.reservation_state,
        updatedAt: toIso(r.updated_at),
      };
    }
  );
}

/** Admin / operations manager only, re-checked under lock in the RPC. Always writes an audit row. */
export async function decideQuotationMarginAction(
  input: z.input<typeof quoteMarginDecisionSchema>
): Promise<ActionResultWith<{ quotationId: string; status: string; updatedAt: string }>> {
  return runCrmAction(
    { permission: "quotes.approve_margin", target: "quotes.margin_decide", schema: quoteMarginDecisionSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const r = one(
        await tx.execute<{
          quotation_id: string;
          quote_number: string;
          revision: number;
          status: string;
          margin_pct: string | null;
          updated_at: DbTimestamp;
        }>(sql`
          select quotation_id, quote_number, revision, status, margin_pct::text as margin_pct, updated_at
          from app.rpc_quote_margin_decide(${v.quotationId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.approve}, ${v.note})
        `),
        "rpc_quote_margin_decide"
      );
      await logAction(tx, {
        action: v.approve ? AUDIT_ACTIONS.quoteMarginApproved : AUDIT_ACTIONS.quoteMarginRejected,
        entityType: "quotation",
        entityId: r.quotation_id,
        summary: `Quote ${r.quote_number} v${r.revision} below-floor margin ${v.approve ? "approved" : "rejected"}`,
        before: { status: "pending_margin_approval" },
        // margin_pct is stripped from history for every role but admin / ops.
        after: { status: r.status, margin_pct: r.margin_pct, note: v.note },
      });
      return { quotationId: r.quotation_id, status: r.status, updatedAt: toIso(r.updated_at) };
    }
  );
}

/**
 * Send, or re-issue the link of, a quote. The link is returned once and cannot be recovered: only
 * its hash is stored, and issuing a new one kills the old one.
 */
export async function sendQuotationAction(
  input: z.input<typeof quoteSendSchema>
): Promise<ActionResultWith<{ quotationId: string; linkPath: string; status: string; expiresAt: string; updatedAt: string }>> {
  return runCrmAction(
    { permission: "quotes.manage", target: "quotes.send", schema: quoteSendSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const { token, hash } = generateQuoteToken();
      const r = one(
        await tx.execute<{
          quotation_id: string;
          quote_number: string;
          revision: number;
          tenant_slug: string;
          from_status: string;
          status: string;
          expires_at: DbTimestamp;
          updated_at: DbTimestamp;
        }>(sql`
          select * from app.rpc_quote_send(${v.quotationId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${hash}, ${v.expiresAt}::timestamptz)
        `),
        "rpc_quote_send"
      );
      const expiresAt = toIso(r.expires_at);
      await logAction(tx, {
        action: AUDIT_ACTIONS.quoteSent,
        entityType: "quotation",
        entityId: r.quotation_id,
        summary: `Quote ${r.quote_number} v${r.revision} ${r.from_status === r.status ? "link re-issued" : "sent"}`,
        before: { status: r.from_status },
        after: { status: r.status, expires_at: expiresAt },
      });
      return {
        quotationId: r.quotation_id,
        linkPath: quoteLinkPath(r.tenant_slug, token),
        status: r.status,
        expiresAt,
        updatedAt: toIso(r.updated_at),
      };
    }
  );
}

export type ConvertedQuote = {
  quotationId: string;
  orderId: string;
  orderNumber: string;
  invoiceId: string | null;
  invoiceNumber: string | null;
  creditOverridden: boolean;
  replayed: boolean;
};

/** Accepted quote -> order / proforma / challan / tax invoice. Atomic, exactly once. */
export async function convertQuotationAction(input: z.input<typeof quoteConvertSchema>): Promise<ActionResultWith<ConvertedQuote>> {
  return runCrmAction(
    {
      permission: "quotes.convert",
      target: "quotes.convert",
      schema: quoteConvertSchema,
      input,
      revalidate: [...PATHS, "/orders", "/invoices", "/inventory"],
    },
    async (tx, v) => {
      const r = one(
        await tx.execute<{
          quotation_id: string;
          quote_number: string;
          order_id: string;
          order_number: string;
          invoice_id: string | null;
          invoice_number: string | null;
          credit_overridden: boolean;
          replayed: boolean;
        }>(sql`
          select * from app.rpc_quote_convert(${v.quotationId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.target}, ${v.warehouseId}::uuid,
            ${v.dueDate}::date, ${v.overrideCredit}, ${v.notes}, ${v.idempotencyKey})
        `),
        "rpc_quote_convert"
      );
      if (!r.replayed) {
        const from = { quotation_id: r.quotation_id, quote_number: r.quote_number };
        await logAction(tx, {
          action: AUDIT_ACTIONS.quoteConverted,
          entityType: "quotation",
          entityId: r.quotation_id,
          summary: `Quote ${r.quote_number} converted to ${v.target.replace(/_/g, " ")}`,
          before: { status: "accepted" },
          after: { status: "converted", order_number: r.order_number, invoice_number: r.invoice_number },
          metadata: { target: v.target, credit_overridden: r.credit_overridden },
        });
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderCreated,
          entityType: "order",
          entityId: r.order_id,
          summary: `Order ${r.order_number} created from quote ${r.quote_number}`,
          metadata: from,
        });
        if (r.invoice_id) {
          await logAction(tx, {
            action: r.credit_overridden ? AUDIT_ACTIONS.invoiceCreditOverride : AUDIT_ACTIONS.invoiceIssued,
            entityType: "invoice",
            entityId: r.invoice_id,
            summary: `${r.invoice_number} issued from quote ${r.quote_number}${r.credit_overridden ? " over the credit limit" : ""}`,
            metadata: from,
          });
        }
      }
      return {
        quotationId: r.quotation_id,
        orderId: r.order_id,
        orderNumber: r.order_number,
        invoiceId: r.invoice_id,
        invoiceNumber: r.invoice_number,
        creditOverridden: r.credit_overridden,
        replayed: r.replayed,
      };
    }
  );
}

/** Sandbox Simulator: mock buyer response. The database refuses it outside sandbox workspaces. */
export async function simulateBuyerResponseAction(
  input: z.input<typeof quoteSimulateSchema>
): Promise<ActionResultWith<{ quotationId: string; status: string; applied: boolean; updatedAt: string }>> {
  return runCrmAction(
    { permission: "quotes.manage", target: "quotes.simulate", schema: quoteSimulateSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const r = one(
        await tx.execute<{
          quotation_id: string;
          quote_number: string;
          revision: number;
          status: string;
          applied: boolean;
          updated_at: DbTimestamp;
        }>(sql`select * from app.rpc_quote_sandbox_respond(${v.quotationId}::uuid, ${v.action}, ${v.message})`),
        "rpc_quote_sandbox_respond"
      );
      if (r.applied) {
        await logAction(tx, {
          action: v.action === "accept" ? AUDIT_ACTIONS.quoteAccepted : AUDIT_ACTIONS.quoteRevisionRequested,
          entityType: "quotation",
          entityId: r.quotation_id,
          summary: `Quote ${r.quote_number}: simulated buyer response`,
          after: { status: r.status, revision: r.revision },
          metadata: { simulated: true },
        });
      }
      return { quotationId: r.quotation_id, status: r.status, applied: r.applied, updatedAt: toIso(r.updated_at) };
    }
  );
}

/** Tenant admin: margin floor, validity, default terms, hold-on-accept default. */
export async function saveQuoteSettingsAction(
  input: z.input<typeof quoteSettingsSchema>
): Promise<ActionResultWith<{ updatedAt: string }>> {
  return runCrmAction(
    { permission: "quotes.settings", target: "quotes.settings", schema: quoteSettingsSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const rows = await tx.execute<{
        validity_days: number;
        reserve_on_accept: boolean;
        floor: string;
        updated_at: string;
      }>(sql`
        select validity_days, reserve_on_accept, app.quote_min_margin()::text as floor, updated_at
        from public.quote_settings where tenant_id = app.current_tenant_id() for update
      `);
      const before = rows[0];
      if (before) {
        if (!v.expectedUpdatedAt) throw new StaleRecordError();
        assertFresh(before.updated_at, v.expectedUpdatedAt);
      }
      const saved = before
        ? await tx.execute<{ updated_at: DbTimestamp }>(sql`
            update public.quote_settings set min_margin_pct = ${v.minMarginPct}::numeric, validity_days = ${v.validityDays},
              reserve_on_accept = ${v.reserveOnAccept}, default_terms = ${v.defaultTerms}
            where tenant_id = app.current_tenant_id() returning updated_at
          `)
        : await tx.execute<{ updated_at: DbTimestamp }>(sql`
            insert into public.quote_settings (tenant_id, min_margin_pct, validity_days, reserve_on_accept, default_terms)
            values (app.current_tenant_id(), ${v.minMarginPct}::numeric, ${v.validityDays}, ${v.reserveOnAccept}, ${v.defaultTerms})
            returning updated_at
          `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.quoteSettingsUpdated,
        entityType: "quote_settings",
        summary: "Quotation settings updated",
        before: before && { min_margin: before.floor, validity_days: before.validity_days, reserve_on_accept: before.reserve_on_accept },
        after: { min_margin: v.minMarginPct, validity_days: v.validityDays, reserve_on_accept: v.reserveOnAccept },
      });
      return { updatedAt: toIso(one(saved, "quote_settings").updated_at) };
    }
  );
}
