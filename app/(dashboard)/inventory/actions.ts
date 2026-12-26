"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS, type AuditAction } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { catalogFailure, invalidInput } from "@/lib/catalog/action-helpers";
import type { StockMutationResult } from "@/lib/catalog/dto";
import {
  stockAdjustSchema,
  stockMoveBucketSchema,
  stockReorderSchema,
  stockReturnSchema,
  stockTransferCancelSchema,
  stockTransferDispatchSchema,
  stockTransferReceiveSchema,
  toRpcBatches,
} from "@/lib/catalog/schemas";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";

/**
 * Every movement goes through a ledger_writer-owned RPC: role re-check under FOR SHARE OF tm,
 * idempotency, snapshot row lock, no-negative check, and append-only ledger legs, all in this
 * transaction. The action-log row is written in the same transaction, once per new operation
 * (an idempotent replay writes nothing new).
 */
const batchesJson = (batches: Parameters<typeof toRpcBatches>[0]): string | null => {
  const rows = toRpcBatches(batches);
  return rows ? JSON.stringify(rows) : null;
};
/** Batches for the action log: only when there are any, so other rows keep their shape. */
const batchLog = (batches: Parameters<typeof toRpcBatches>[0]) => (batches.length > 0 ? { batches: toRpcBatches(batches) } : {});

type RpcRow = { operation_id: string; transfer_id: string | null; replayed: boolean };

async function finish(
  tx: DbTx,
  rows: RpcRow[],
  log: { action: AuditAction; entityType: string; entityId: string | null; summary: string; metadata: Record<string, unknown> }
): Promise<StockMutationResult> {
  const row = rows[0];
  if (!row) throw new Error("Stock RPC returned no row");
  const result: StockMutationResult = {
    operationId: row.operation_id,
    transferId: row.transfer_id,
    replayed: row.replayed,
  };
  if (!row.replayed) {
    await logAction(tx, {
      action: log.action,
      entityType: log.entityType,
      entityId: log.entityId ?? row.transfer_id,
      summary: log.summary,
      metadata: { ...log.metadata, operation_id: row.operation_id, transfer_id: row.transfer_id },
    });
  }
  return result;
}

function revalidateInventory(): void {
  revalidatePath("/inventory");
  revalidatePath("/catalog");
  revalidatePath("/dashboard");
}

export async function adjustStockAction(
  input: z.input<typeof stockAdjustSchema>
): Promise<ActionResultWith<StockMutationResult>> {
  const guard = await guardTenantAction("inventory.adjust", "inventory.stock.adjust");
  if (!guard.ok) return guard.failure;
  const parsed = stockAdjustSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<RpcRow>(sql`
        select * from app.rpc_stock_adjust(
          ${v.warehouseId}::uuid, ${v.productId}::uuid, ${v.bucket}::public.stock_bucket,
          ${v.quantityDelta}::numeric, ${v.movementType}, ${v.reason}, ${v.notes}, ${v.idempotencyKey}, ${batchesJson(v.batches)}::jsonb
        )
      `);
      return finish(tx, rows, {
        action: AUDIT_ACTIONS.stockAdjusted,
        entityType: "product",
        entityId: v.productId,
        summary: `Stock ${v.movementType}: ${v.quantityDelta} ${v.bucket}`,
        metadata: {
          warehouse_id: v.warehouseId,
          bucket: v.bucket,
          movement_type: v.movementType,
          quantity_delta: v.quantityDelta,
          reason: v.reason,
          ...batchLog(v.batches),
        },
      });
    });
    revalidateInventory();
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "inventory-adjust");
  }
}

export async function moveStockBucketAction(
  input: z.input<typeof stockMoveBucketSchema>
): Promise<ActionResultWith<StockMutationResult>> {
  const guard = await guardTenantAction("inventory.adjust", "inventory.stock.move_bucket");
  if (!guard.ok) return guard.failure;
  const parsed = stockMoveBucketSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<RpcRow>(sql`
        select * from app.rpc_stock_move_bucket(
          ${v.warehouseId}::uuid, ${v.productId}::uuid, ${v.fromBucket}::public.stock_bucket,
          ${v.toBucket}::public.stock_bucket, ${v.quantity}::numeric, ${v.reason}, ${v.notes}, ${v.idempotencyKey},
          ${batchesJson(v.batches)}::jsonb
        )
      `);
      return finish(tx, rows, {
        action: AUDIT_ACTIONS.stockBucketMoved,
        entityType: "product",
        entityId: v.productId,
        summary: `Moved ${v.quantity} from ${v.fromBucket} to ${v.toBucket}`,
        metadata: {
          warehouse_id: v.warehouseId,
          from_bucket: v.fromBucket,
          to_bucket: v.toBucket,
          quantity: v.quantity,
          reason: v.reason,
          ...batchLog(v.batches),
        },
      });
    });
    revalidateInventory();
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "inventory-move-bucket");
  }
}

export async function dispatchTransferAction(
  input: z.input<typeof stockTransferDispatchSchema>
): Promise<ActionResultWith<StockMutationResult>> {
  const guard = await guardTenantAction("inventory.adjust", "inventory.transfer.dispatch");
  if (!guard.ok) return guard.failure;
  const parsed = stockTransferDispatchSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<RpcRow>(sql`
        select * from app.rpc_stock_transfer_dispatch(
          ${v.fromWarehouseId}::uuid, ${v.toWarehouseId}::uuid, ${v.productId}::uuid,
          ${v.quantity}::numeric, ${v.notes}, ${v.idempotencyKey}, ${batchesJson(v.batches)}::jsonb
        )
      `);
      return finish(tx, rows, {
        action: AUDIT_ACTIONS.stockTransferDispatched,
        entityType: "stock_transfer",
        entityId: null,
        summary: `Transfer dispatched: ${v.quantity}`,
        metadata: {
          from_warehouse_id: v.fromWarehouseId,
          to_warehouse_id: v.toWarehouseId,
          product_id: v.productId,
          quantity: v.quantity,
          ...batchLog(v.batches),
        },
      });
    });
    revalidateInventory();
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "inventory-transfer-dispatch");
  }
}

export async function receiveTransferAction(
  input: z.input<typeof stockTransferReceiveSchema>
): Promise<ActionResultWith<StockMutationResult>> {
  const guard = await guardTenantAction("inventory.adjust", "inventory.transfer.receive");
  if (!guard.ok) return guard.failure;
  const parsed = stockTransferReceiveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<RpcRow>(sql`
        select * from app.rpc_stock_transfer_receive(
          ${v.transferId}::uuid, ${v.damagedQuantity}::numeric, ${v.lostQuantity}::numeric, ${v.notes},
          ${v.idempotencyKey}, ${batchesJson(v.batches)}::jsonb
        )
      `);
      return finish(tx, rows, {
        action: AUDIT_ACTIONS.stockTransferReceived,
        entityType: "stock_transfer",
        entityId: v.transferId,
        summary: `Transfer received (damaged on arrival: ${v.damagedQuantity}, lost in transit: ${v.lostQuantity})`,
        metadata: { damaged_quantity: v.damagedQuantity, lost_quantity: v.lostQuantity, ...batchLog(v.batches) },
      });
    });
    revalidateInventory();
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "inventory-transfer-receive");
  }
}

export async function cancelTransferAction(
  input: z.input<typeof stockTransferCancelSchema>
): Promise<ActionResultWith<StockMutationResult>> {
  const guard = await guardTenantAction("inventory.adjust", "inventory.transfer.cancel");
  if (!guard.ok) return guard.failure;
  const parsed = stockTransferCancelSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<RpcRow>(sql`
        select * from app.rpc_stock_transfer_cancel(${v.transferId}::uuid, ${v.reason}, ${v.idempotencyKey})
      `);
      return finish(tx, rows, {
        action: AUDIT_ACTIONS.stockTransferCancelled,
        entityType: "stock_transfer",
        entityId: v.transferId,
        summary: "Transfer cancelled",
        metadata: { reason: v.reason },
      });
    });
    revalidateInventory();
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "inventory-transfer-cancel");
  }
}

export async function recordReturnAction(
  input: z.input<typeof stockReturnSchema>
): Promise<ActionResultWith<StockMutationResult>> {
  const guard = await guardTenantAction("inventory.adjust", "inventory.stock.return");
  if (!guard.ok) return guard.failure;
  const parsed = stockReturnSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<RpcRow>(sql`
        select * from app.rpc_stock_return(
          ${v.warehouseId}::uuid, ${v.productId}::uuid, ${v.quantity}::numeric, ${v.condition},
          ${v.referenceType}, ${v.referenceId}, ${v.channel}, ${v.reason}, ${v.notes}, ${v.idempotencyKey},
          ${batchesJson(v.batches)}::jsonb
        )
      `);
      return finish(tx, rows, {
        action: AUDIT_ACTIONS.stockReturned,
        entityType: "product",
        entityId: v.productId,
        summary: `Customer return: ${v.quantity} (${v.condition})`,
        metadata: {
          warehouse_id: v.warehouseId,
          quantity: v.quantity,
          condition: v.condition,
          reference_type: v.referenceType,
          reference_id: v.referenceId,
          channel: v.channel,
          ...batchLog(v.batches),
        },
      });
    });
    revalidateInventory();
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "inventory-return");
  }
}

export async function setReorderSettingsAction(input: z.input<typeof stockReorderSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("inventory.settings", "inventory.reorder.update");
  if (!guard.ok) return guard.failure;
  const parsed = stockReorderSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{
        old_reorder_point: string | null;
        old_reorder_qty: string | null;
        old_bin_id: string | null;
        existed: boolean;
      }>(sql`
        select old_reorder_point::text as old_reorder_point, old_reorder_qty::text as old_reorder_qty,
               old_bin_id, existed
        from app.rpc_stock_set_reorder(
          ${v.warehouseId}::uuid, ${v.productId}::uuid, ${v.reorderPoint}::numeric,
          ${v.reorderQty}::numeric, ${v.binId}::uuid
        )
      `);
      const old = rows[0];
      await logAction(tx, {
        action: AUDIT_ACTIONS.stockReorderUpdated,
        entityType: "product",
        entityId: v.productId,
        summary: "Reorder settings updated",
        before: old?.existed
          ? { reorder_point: old.old_reorder_point, reorder_qty: old.old_reorder_qty, bin_id: old.old_bin_id }
          : { reorder_point: null, reorder_qty: null, bin_id: null },
        after: { reorder_point: v.reorderPoint, reorder_qty: v.reorderQty, bin_id: v.binId },
        metadata: { warehouse_id: v.warehouseId },
      });
    });
    revalidateInventory();
    return { ok: true };
  } catch (err) {
    return catalogFailure(err, "inventory-reorder");
  }
}
