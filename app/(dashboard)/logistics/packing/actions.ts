"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant } from "@/lib/db";
import type { ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { logisticsFailure } from "@/lib/logistics/action-helpers";
import { getOrderPackingDetail } from "@/lib/logistics/pick-lists";
import type { PackingCompleted, PackingLookup } from "@/lib/logistics/pick-pack-dto";
import { packingCompleteSchema, packingLookupSchema } from "@/lib/logistics/pick-pack-schemas";

const PACKERS = ["tenant_admin", "operations_manager", "warehouse_staff"] as const;

/** For the scan field: getOrderPackingDetail as an action. */
export async function findOrderToPackAction(lookup: string): Promise<ActionResultWith<PackingLookup>> {
  const guard = await guardTenantAction("orders.fulfil", "order.packing.lookup");
  if (!guard.ok) return guard.failure;
  const parsed = packingLookupSchema.safeParse(lookup);
  if (!parsed.success) return { ok: false, error: "invalid_input", fieldErrors: { lookup: parsed.error.issues.map((i) => i.message) } };
  try {
    const data = await getOrderPackingDetail(parsed.data);
    return data.order || data.matches.length > 0 ? { ok: true, data } : { ok: false, error: "not_found", detail: "order_id" };
  } catch (err) {
    return logisticsFailure(err, "order-packing-lookup");
  }
}

/**
 * Packs an order after its scan. What the browser found is not trusted: Postgres compares every (product, batch, quantity)
 * with the lines, combo parts and reserved batches under the order's lock. Refusals: `pack_mismatch` (unknown_item, wrong_batch,
 * batch_missing, over_scanned, pack_incomplete, manual_check_required, stock_not_reserved), `insufficient_unexpired_stock`
 * (reserved_batch_expired), `invalid_transition`, `stale`.
 */
export async function completeOrderPackingAction(input: z.input<typeof packingCompleteSchema>): Promise<ActionResultWith<PackingCompleted>> {
  const guard = await guardTenantAction("orders.fulfil", "order.packing.complete");
  if (!guard.ok) return guard.failure;
  const parsed = packingCompleteSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const scans = JSON.stringify(v.scans.map((s) => ({ product_id: s.productId, batch_id: s.batchId, quantity: s.scannedQty })));
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PACKERS);
      const rows = await tx.execute<{ r: unknown }>(
        sql`select app.rpc_order_pack_verify(${v.orderId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${scans}::jsonb, ${v.manualItemsChecked}, ${v.idempotencyKey}) as r`
      );
      const r = rpcDto<PackingCompleted & { fromStatus: string; batchCount: number; manualItems: number }>(rows[0]?.r, "rpc_order_pack_verify");
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderPackedVerified, entityType: "order", entityId: r.orderId, summary: `Order ${r.orderNumber ?? r.orderId} packed after a scan`,
          before: { status: r.fromStatus }, after: { status: r.status },
          metadata: { order_number: r.orderNumber, verification_id: r.verificationId, units: r.units, batches: r.batchCount, manual_items: r.manualItems },
        });
      }
      return {
        orderId: r.orderId, orderNumber: r.orderNumber, status: r.status, packedAt: new Date(r.packedAt).toISOString(), updatedAt: new Date(r.updatedAt).toISOString(),
        verificationId: r.verificationId, units: r.units, replayed: r.replayed,
      };
    });
    revalidatePath("/orders");
    revalidatePath("/logistics");
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "order-packing-complete");
  }
}
