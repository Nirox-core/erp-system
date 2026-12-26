"use server";

import { sql, type SQL } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/rbac";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { toRpcBatches } from "@/lib/catalog/schemas";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { returnsFailure } from "@/lib/returns/action-helpers";
import type { ClaimUpdateResult, RefundResult, ReturnCloseResult, ReturnCreateResult, ReturnReceiveResult, ReturnResolveResult } from "@/lib/returns/dto";
import {
  claimUpdateSchema,
  orderRefundSchema,
  returnCloseSchema,
  returnCreateSchema,
  returnReceiveSchema,
  returnResolveSchema,
  type ClaimUpdateInput,
  type OrderRefundInput,
  type ReturnCloseInput,
  type ReturnCreateInput,
  type ReturnReceiveInput,
  type ReturnResolveInput,
} from "@/lib/returns/schemas";

/**
 * Returns desk. Guard (session + RBAC) -> Zod -> tenant transaction: the role again under lock, one ledger_writer RPC that
 * locks the rows and works out every quantity and amount, one action-log row. A replayed key returns the first result and
 * logs nothing.
 */
function refresh(): void {
  for (const path of ["/returns", "/orders", "/invoices", "/inventory", "/dashboard"]) revalidatePath(path);
}

async function rpc<T>(tx: DbTx, call: SQL, name: string): Promise<T> {
  const rows = await tx.execute<{ r: unknown }>(sql`select ${call} as r`);
  return rpcDto<T>(rows[0]?.r, name);
}

export async function createReturnRequestAction(input: ReturnCreateInput): Promise<ActionResultWith<ReturnCreateResult>> {
  const guard = await guardTenantAction("returns.create", "returns.create");
  if (!guard.ok) return guard.failure;
  const parsed = returnCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const payload = {
    order_id: v.orderId,
    reason: v.reason,
    notes: v.notes,
    items: v.items.map((i) => ({ order_item_id: i.orderItemId, ...(i.componentProductId && { component_product_id: i.componentProductId }), quantity: i.quantity })),
  };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["returns.create"]);
      const r = await rpc<ReturnCreateResult>(tx, sql`app.rpc_return_create(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey})`, "rpc_return_create");
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.returnCreated,
          entityType: "return_request",
          entityId: r.returnRequestId,
          summary: `Return ${r.returnNumber} opened`,
          after: { status: r.status, items: payload.items },
          metadata: { return_number: r.returnNumber, order_id: r.orderId, units: r.units, reason: v.reason },
        });
      }
      return r;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return returnsFailure(err, "returns-create");
  }
}

/** Grades the goods in hand. Works with quantities and batches only, and answers with nothing else. */
export async function receiveReturnRequestAction(input: ReturnReceiveInput): Promise<ActionResultWith<ReturnReceiveResult>> {
  const guard = await guardTenantAction("returns.receive", "returns.receive");
  if (!guard.ok) return guard.failure;
  const parsed = returnReceiveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const payload = {
    items: v.items.map((i) => ({ item_id: i.itemId, good_qty: i.goodQty, damaged_qty: i.damagedQty })),
    complete: v.complete,
    reason: v.reason,
    ...(v.batches.length > 0 && { batches: toRpcBatches(v.batches) }),
  };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["returns.receive"]);
      const r = await rpc<ReturnReceiveResult>(
        tx,
        sql`app.rpc_return_receive(${v.returnRequestId}::uuid, ${JSON.stringify(payload)}::jsonb, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey})`,
        "rpc_return_receive"
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.returnReceived,
          entityType: "return_request",
          entityId: r.returnRequestId,
          summary: `Return ${r.returnNumber} received`,
          after: { status: r.status, items: payload.items, ...(payload.batches && { batches: payload.batches }) },
          metadata: {
            return_number: r.returnNumber, order_id: r.orderId, good: r.good, damaged: r.damaged, remaining: r.remaining, expired_moved_to_damaged: r.expiredMoved,
            reason: v.reason,
          },
        });
      }
      return r;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return returnsFailure(err, "returns-receive");
  }
}

/** Refund, exchange or marketplace claim. The refundable amount and the replacement's price are worked out in Postgres. */
export async function resolveReturnRequestAction(input: ReturnResolveInput): Promise<ActionResultWith<ReturnResolveResult>> {
  const guard = await guardTenantAction("returns.resolve", "returns.resolve");
  if (!guard.ok) return guard.failure;
  const parsed = returnResolveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const payload =
    v.resolution === "refund"
      ? {
          resolution: v.resolution,
          credit_note_id: v.creditNoteId ?? undefined,
          method: v.method ?? undefined,
          amount: v.amount ?? undefined,
          reference: v.reference ?? undefined,
          register_id: v.registerId ?? undefined,
        }
      : v.resolution === "exchange"
        ? { resolution: v.resolution, lines: v.lines?.map((l) => ({ product_id: l.productId, quantity: l.quantity })), warehouse_id: v.warehouseId ?? undefined }
        : { resolution: v.resolution, claimed_amount: v.claimedAmount, claim_reference: v.claimReference ?? undefined, evidence_notes: v.evidenceNotes ?? undefined };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["returns.resolve"]);
      const r = await rpc<ReturnResolveResult>(
        tx,
        sql`app.rpc_return_resolve(${v.returnRequestId}::uuid, ${JSON.stringify(payload)}::jsonb, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey})`,
        "rpc_return_resolve"
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.returnResolved,
          entityType: "return_request",
          entityId: r.returnRequestId,
          summary: `Return ${r.returnNumber} resolved: ${r.resolution.replace(/_/g, " ")}`,
          before: { status: "inspected" },
          after: {
            status: r.status, resolution: r.resolution, credit_number: r.creditNumber, credit_amount: r.creditAmount, replacement_order: r.replacementOrderNumber,
            claim_status: r.claimStatus, claimed_amount: r.claimedAmount, currency: r.currency,
          },
          metadata: {
            return_number: r.returnNumber, order_id: r.orderId, credit_note_id: r.creditNoteId, replacement_order_id: r.replacementOrderId, claim_id: r.claimId,
            ...(r.refund && { refund_id: r.refund.refundId, refund_amount: r.refund.amount, refund_method: r.refund.method }),
          },
        });
        if (r.refund) {
          await logRefund(tx, { ...r.refund, replayed: false }, { orderId: r.orderId, returnRequestId: r.returnRequestId, creditNoteId: r.creditNoteId, reference: payloadReference(v) });
        }
      }
      return r;
    });
    refresh();
    revalidatePath("/pos");
    return { ok: true, data };
  } catch (err) {
    return returnsFailure(err, "returns-resolve");
  }
}

function payloadReference(v: { resolution: string; reference?: string | null }): string | null {
  return v.resolution === "refund" ? v.reference ?? null : null;
}

/** One row per payment to a buyer, on the invoice, whichever form recorded it. */
async function logRefund(
  tx: DbTx,
  r: RefundResult,
  link: { orderId?: string | null; returnRequestId?: string | null; creditNoteId?: string | null; reference: string | null }
): Promise<void> {
  await logAction(tx, {
    action: AUDIT_ACTIONS.orderRefundRecorded,
    entityType: "payment_refund",
    entityId: r.refundId,
    summary: `Refund on ${r.invoiceNumber} recorded`,
    after: { amount: r.amount, currency: r.currency, method: r.method, reference: link.reference },
    metadata: {
      invoice_id: r.invoiceId, invoice_number: r.invoiceNumber, order_id: link.orderId ?? null, return_request_id: link.returnRequestId ?? null,
      credit_note_id: link.creditNoteId ?? null, still_owed: r.stillOwed,
    },
  });
}

export async function closeReturnRequestAction(input: ReturnCloseInput): Promise<ActionResultWith<ReturnCloseResult>> {
  const guard = await guardTenantAction("returns.resolve", "returns.close");
  if (!guard.ok) return guard.failure;
  const parsed = returnCloseSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["returns.resolve"]);
      const r = await rpc<ReturnCloseResult>(
        tx,
        sql`app.rpc_return_close(${v.returnRequestId}::uuid, ${v.decision}, ${v.reason}, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey})`,
        "rpc_return_close"
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.returnClosed,
          entityType: "return_request",
          entityId: r.returnRequestId,
          summary: `Return ${r.returnNumber} ${r.status}`,
          before: { status: r.oldStatus },
          after: { status: r.status },
          metadata: { return_number: r.returnNumber, reason: v.reason },
        });
      }
      return r;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return returnsFailure(err, "returns-close");
  }
}

export async function updateMarketplaceClaimAction(input: ClaimUpdateInput): Promise<ActionResultWith<ClaimUpdateResult>> {
  const guard = await guardTenantAction("returns.resolve", "returns.claim.update");
  if (!guard.ok) return guard.failure;
  const parsed = claimUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  // JSON.stringify drops the fields that were left out, and the RPC keeps their values.
  const payload = {
    status: v.status, claim_reference: v.claimReference, claimed_amount: v.claimedAmount, reimbursed_amount: v.reimbursedAmount, evidence_notes: v.evidenceNotes,
  };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["returns.resolve"]);
      const r = await rpc<ClaimUpdateResult>(
        tx,
        sql`app.rpc_marketplace_claim_update(${v.claimId}::uuid, ${JSON.stringify(payload)}::jsonb, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey})`,
        "rpc_marketplace_claim_update"
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.marketplaceClaimUpdated,
          entityType: "marketplace_claim",
          entityId: r.claimId,
          summary: r.oldStatus === r.status ? "Marketplace claim edited" : `Marketplace claim ${r.status.replace(/_/g, " ")}`,
          before: { status: r.oldStatus },
          after: { status: r.status, claimed_amount: r.claimedAmount, reimbursed_amount: r.reimbursedAmount, currency: r.currency, claim_reference: v.claimReference },
          metadata: { return_request_id: r.returnRequestId, evidence_changed: v.evidenceNotes !== undefined },
        });
      }
      return r;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return returnsFailure(err, "returns-claim-update");
  }
}

/** Money already paid back to the buyer by UPI, card or bank, or cash (from an open register when one is given). */
export async function recordOrderRefundAction(input: OrderRefundInput): Promise<ActionResultWith<RefundResult>> {
  const guard = await guardTenantAction("refunds.manage", "refunds.record");
  if (!guard.ok) return guard.failure;
  const parsed = orderRefundSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const payload = {
    order_id: v.orderId ?? undefined,
    invoice_id: v.invoiceId ?? undefined,
    credit_note_id: v.creditNoteId ?? undefined,
    return_request_id: v.returnRequestId ?? undefined,
    method: v.method,
    amount: v.amount ?? undefined,
    reference: v.reference ?? undefined,
    register_id: v.registerId ?? undefined,
  };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["refunds.manage"]);
      const r = await rpc<RefundResult>(tx, sql`app.rpc_order_refund(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey})`, "rpc_order_refund");
      if (!r.replayed) await logRefund(tx, r, { orderId: v.orderId, returnRequestId: v.returnRequestId, creditNoteId: v.creditNoteId, reference: v.reference });
      return r;
    });
    refresh();
    revalidatePath("/pos");
    return { ok: true, data };
  } catch (err) {
    return returnsFailure(err, "refunds-record");
  }
}
