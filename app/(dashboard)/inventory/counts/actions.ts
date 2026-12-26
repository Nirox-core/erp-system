"use server";

import { sql, type SQL } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { catalogFailure, invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { toRpcBatches } from "@/lib/catalog/schemas";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import type { StockCountPosted, StockCountSaved } from "@/lib/inventory/dto";
import {
  stockCountApproveSchema,
  stockCountCancelSchema,
  stockCountCreateSchema,
  stockCountSaveSchema,
  stockCountSubmitSchema,
} from "@/lib/inventory/schemas";

/**
 * Physical stock counts. Guard (session + RBAC) -> Zod -> tenant transaction: role re-read under lock, one ledger_writer
 * RPC, one action-log row. Only an approval moves stock: every difference becomes a new stock_ledger row, or none does.
 * No cost or value is read or returned.
 */
const COUNTERS = ["tenant_admin", "operations_manager", "warehouse_staff"] as const;
const APPROVERS = ["tenant_admin", "operations_manager"] as const;

async function rpc<T>(tx: DbTx, call: SQL, name: string): Promise<T> {
  const rows = await tx.execute<{ r: unknown }>(sql`select ${call} as r`);
  return rpcDto<T>(rows[0]?.r, name);
}

function refresh(sessionId?: string): void {
  revalidatePath("/inventory/counts");
  if (sessionId) revalidatePath(`/inventory/counts/${sessionId}`);
}

type Created = { sessionId: string; countNumber: string; lineCount: number; replayed: boolean };

export async function createStockCountSessionAction(input: z.input<typeof stockCountCreateSchema>): Promise<ActionResultWith<Created>> {
  const guard = await guardTenantAction("inventory.count", "inventory.count.create");
  if (!guard.ok) return guard.failure;
  const parsed = stockCountCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const payload = { warehouse_id: v.warehouseId, bin_id: v.binId, product_ids: [...new Set(v.productIds)].sort(), notes: v.notes };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, COUNTERS);
      const r = await rpc<Created>(tx, sql`app.rpc_stock_count_create(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey})`, "rpc_stock_count_create");
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.stockCountCreated, entityType: "stock_count", entityId: r.sessionId, summary: `Stock count ${r.countNumber} started`,
          metadata: { count_number: r.countNumber, warehouse_id: v.warehouseId, bin_id: v.binId, line_count: r.lineCount, chosen_products: payload.product_ids.length },
        });
      }
      return { sessionId: r.sessionId, countNumber: r.countNumber, lineCount: r.lineCount, replayed: r.replayed };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "stock-count-create");
  }
}

/** Saves counted lines one by one (several people count at once; the last save of a line wins). Reopens a submitted count. */
export async function saveStockCountLinesAction(input: z.input<typeof stockCountSaveSchema>): Promise<ActionResultWith<StockCountSaved>> {
  const guard = await guardTenantAction("inventory.count", "inventory.count.save");
  if (!guard.ok) return guard.failure;
  const parsed = stockCountSaveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const lines = v.lines.map((l) => ({
    ...(l.lineId ? { line_id: l.lineId } : { product_id: l.productId, ...toRpcBatches([{ ...l, productId: undefined }])?.[0] }),
    counted_qty: l.countedQty,
    ...(l.reason && { reason: l.reason }),
    ...(l.seenQty !== null && { seen_qty: l.seenQty }),
  }));
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, COUNTERS);
      const r = await rpc<StockCountSaved>(tx, sql`app.rpc_stock_count_save(${v.sessionId}::uuid, ${JSON.stringify(lines)}::jsonb)`, "rpc_stock_count_save");
      await logAction(tx, {
        action: AUDIT_ACTIONS.stockCountSaved, entityType: "stock_count", entityId: r.sessionId, summary: `Stock count ${r.countNumber}: ${r.savedCount} line(s) counted`,
        metadata: { count_number: r.countNumber, saved_count: r.savedCount, recounted: v.lines.filter((l) => l.seenQty !== null).length, reopened: r.reopened, moved_line_ids: r.movedLineIds, lines },
      });
      return r;
    });
    refresh(v.sessionId);
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "stock-count-save");
  }
}

type Submitted = { sessionId: string; countNumber: string; status: "pending_approval"; updatedAt: string; countedLines: number; uncountedLines: number };

export async function submitStockCountAction(input: z.input<typeof stockCountSubmitSchema>): Promise<ActionResultWith<Submitted>> {
  const guard = await guardTenantAction("inventory.count", "inventory.count.submit");
  if (!guard.ok) return guard.failure;
  const parsed = stockCountSubmitSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, COUNTERS);
      const r = await rpc<Submitted>(
        tx, sql`app.rpc_stock_count_submit(${v.sessionId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.allowUncounted})`, "rpc_stock_count_submit"
      );
      await logAction(tx, {
        action: AUDIT_ACTIONS.stockCountSubmitted, entityType: "stock_count", entityId: r.sessionId, summary: `Stock count ${r.countNumber} sent for approval`,
        after: { status: r.status }, metadata: { count_number: r.countNumber, counted_lines: r.countedLines, uncounted_lines: r.uncountedLines },
      });
      return r;
    });
    refresh(v.sessionId);
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "stock-count-submit");
  }
}

/**
 * Posts all differences or nothing. `stock_count_state` with detail `stock_moved` = a counted line's stock changed after it
 * was counted (count those lines again); `variance_exceeds_available` = the missing units are held for orders.
 */
export async function approveStockCountAction(input: z.input<typeof stockCountApproveSchema>): Promise<ActionResultWith<StockCountPosted>> {
  const guard = await guardTenantAction("inventory.count_approve", "inventory.count.approve");
  if (!guard.ok) return guard.failure;
  const parsed = stockCountApproveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, APPROVERS);
      const { warehouseId, operationId, ...r } = await rpc<StockCountPosted & { warehouseId: string; operationId: string }>(
        tx, sql`app.rpc_stock_count_approve(${v.sessionId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey})`, "rpc_stock_count_approve"
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.stockCountApproved, entityType: "stock_count", entityId: r.sessionId, summary: `Stock count ${r.countNumber} posted: ${r.adjustedLines} line(s) adjusted`,
          before: { status: "pending_approval" }, after: { status: r.status, units_added: r.unitsAdded, units_removed: r.unitsRemoved },
          metadata: { count_number: r.countNumber, warehouse_id: warehouseId, operation_id: operationId, adjusted_lines: r.adjustedLines, counted_by_approver: r.countedByApprover },
        });
      }
      return r;
    });
    refresh(v.sessionId);
    for (const path of ["/inventory", "/catalog", "/dashboard"]) revalidatePath(path);
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "stock-count-approve");
  }
}

export async function cancelStockCountAction(input: z.input<typeof stockCountCancelSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("inventory.count", "inventory.count.cancel");
  if (!guard.ok) return guard.failure;
  const parsed = stockCountCancelSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, COUNTERS);
      const r = await rpc<{ sessionId: string; countNumber: string; oldStatus: string; status: string }>(
        tx, sql`app.rpc_stock_count_cancel(${v.sessionId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.reason})`, "rpc_stock_count_cancel"
      );
      await logAction(tx, {
        action: AUDIT_ACTIONS.stockCountCancelled, entityType: "stock_count", entityId: r.sessionId, summary: `Stock count ${r.countNumber} cancelled`,
        before: { status: r.oldStatus }, after: { status: r.status }, metadata: { count_number: r.countNumber, reason: v.reason },
      });
    });
    refresh(v.sessionId);
    return { ok: true };
  } catch (err) {
    return catalogFailure(err, "stock-count-cancel");
  }
}
