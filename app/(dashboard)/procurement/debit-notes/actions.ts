"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/rbac";
import { requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { invalid, phase8Failure } from "@/lib/procurement/action-helpers";
import type { SupplierReturnCreateResult, SupplierReturnIssueResult } from "@/lib/procurement/dto";
import {
  supplierReturnCancelSchema,
  supplierReturnCreateSchema,
  supplierReturnIssueSchema,
  type SupplierReturnCancelInput,
  type SupplierReturnCreateInput,
  type SupplierReturnIssueInput,
} from "@/lib/procurement/schemas";

/**
 * Goods going back to a supplier. A draft moves nothing. Issuing takes the units out of stock (marketplace pushes are
 * queued by the balance triggers), lowers the purchase order and gives out the DN- number, all in one transaction.
 */
const MANAGERS = PERMISSIONS["procurement.manage"];

function refresh(...paths: string[]): void {
  revalidatePath("/procurement", "layout");
  for (const path of paths) revalidatePath(path);
}

export async function createSupplierReturnAction(input: SupplierReturnCreateInput): Promise<ActionResultWith<SupplierReturnCreateResult>> {
  const guard = await guardTenantAction("procurement.manage", "procurement.debit_note.create");
  if (!guard.ok) return guard.failure;
  const parsed = supplierReturnCreateSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const payload = {
    supplier_id: v.supplierId, purchase_order_id: v.purchaseOrderId ?? undefined, warehouse_id: v.warehouseId, reason: v.reason, notes: v.notes ?? undefined,
    currency: v.currency ?? undefined, exchange_rate: v.exchangeRate ?? undefined,
    lines: v.lines.map((l) => ({
      product_id: l.productId, batch_id: l.batchId ?? undefined, source_bucket: l.sourceBucket, quantity: l.quantity, unit_cost: l.unitCost, tax_rate: l.taxRate,
    })),
  };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_supplier_return_create(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey}) as r`);
      const r = rpcDto<SupplierReturnCreateResult>(rows[0]?.r, "rpc_supplier_return_create");
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.supplierReturnCreated,
          entityType: "supplier_return",
          entityId: r.supplierReturnId,
          summary: "Supplier return drafted",
          after: { status: r.status, grand_total: r.grandTotal, currency: r.currency, reason: v.reason },
          metadata: { supplier_id: v.supplierId, purchase_order_id: v.purchaseOrderId ?? null, warehouse_id: v.warehouseId, lines: r.lines },
        });
      }
      return r;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "procurement.debit_note.create");
  }
}

export async function issueSupplierReturnAction(input: SupplierReturnIssueInput): Promise<ActionResultWith<SupplierReturnIssueResult>> {
  const guard = await guardTenantAction("procurement.manage", "procurement.debit_note.issue");
  if (!guard.ok) return guard.failure;
  const parsed = supplierReturnIssueSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const rows = await tx.execute<{ r: unknown }>(
        sql`select app.rpc_supplier_return_issue(${v.supplierReturnId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey}) as r`
      );
      const r = rpcDto<SupplierReturnIssueResult>(rows[0]?.r, "rpc_supplier_return_issue");
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.supplierReturnIssued,
          entityType: "supplier_return",
          entityId: r.supplierReturnId,
          summary: `Debit note ${r.debitNoteNumber} issued`,
          before: { status: "draft" },
          after: { status: r.status, debit_note_number: r.debitNoteNumber },
          metadata: {
            grand_total: r.grandTotal, currency: r.currency, applied_to_purchase_order: r.appliedAmount, supplier_credit: r.creditAmount, purchase_order_id: r.purchaseOrderId,
          },
        });
      }
      return r;
    });
    refresh("/inventory", "/dashboard");
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "procurement.debit_note.issue");
  }
}

export async function cancelSupplierReturnAction(input: SupplierReturnCancelInput): Promise<ActionResult> {
  const guard = await guardTenantAction("procurement.manage", "procurement.debit_note.cancel");
  if (!guard.ok) return guard.failure;
  const parsed = supplierReturnCancelSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      await tx.execute(sql`select app.rpc_supplier_return_cancel(${v.supplierReturnId}::uuid, ${v.expectedUpdatedAt}::timestamptz)`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.supplierReturnCancelled,
        entityType: "supplier_return",
        entityId: v.supplierReturnId,
        summary: "Supplier return draft cancelled",
        before: { status: "draft" },
        after: { status: "cancelled" },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return phase8Failure(err, "procurement.debit_note.cancel");
  }
}
