"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant } from "@/lib/db";
import type { ActionFailure, ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { logisticsFailure } from "@/lib/logistics/action-helpers";
import { loadPickListProblems } from "@/lib/logistics/pick-lists";
import type { PickListProblem } from "@/lib/logistics/pick-pack-dto";
import { pickListCloseSchema, pickListCreateSchema } from "@/lib/logistics/pick-pack-schemas";

/** Combined pick lists: guard (orders.fulfil) -> Zod -> role re-read under lock -> RPC -> one action-log row. No stock moves here. */
const PICKERS = ["tenant_admin", "operations_manager", "warehouse_staff"] as const;

type Created = { pickListId: string; pickListNumber: string; orderCount: number; replayed: boolean };
/** `orders` names the orders in the way, for the pick_list_state and not_found refusals. */
export type PickListCreateFailure = ActionFailure & { orders?: PickListProblem[] };

export async function createCombinedPickListAction(input: z.input<typeof pickListCreateSchema>): Promise<{ ok: true; data: Created } | PickListCreateFailure> {
  const guard = await guardTenantAction("orders.fulfil", "pick_list.create");
  if (!guard.ok) return guard.failure;
  const parsed = pickListCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PICKERS);
      const payload = JSON.stringify({ warehouse_id: v.warehouseId, order_ids: v.orderIds });
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_pick_list_create(${payload}::jsonb, ${v.idempotencyKey}) as r`);
      const r = rpcDto<Created>(rows[0]?.r, "rpc_pick_list_create");
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.pickListCreated, entityType: "pick_list", entityId: r.pickListId, summary: `Pick list ${r.pickListNumber} created for ${r.orderCount} order(s)`,
          metadata: { pick_list_number: r.pickListNumber, warehouse_id: v.warehouseId, order_count: r.orderCount },
        });
      }
      return r;
    });
    revalidatePath("/logistics");
    return { ok: true, data };
  } catch (err) {
    const failure = logisticsFailure(err, "pick-list-create");
    if (failure.error !== "pick_list_state" && failure.error !== "not_found") return failure;
    try {
      const orders = await withTenant(async (tx) => {
        await requireRoleLocked(tx, PICKERS);
        return loadPickListProblems(tx, v.warehouseId, v.orderIds);
      });
      return { ...failure, orders };
    } catch (problem) {
      // The refusal itself still has to reach the user, only without the order numbers.
      logisticsFailure(problem, "pick-list-problems");
      return failure;
    }
  }
}

type Closed = { pickListId: string; pickListNumber: string; status: "completed" | "cancelled"; replayed: boolean };

/** Completed: everything is picked. Cancelled: not needed. Either way its orders can go on another list; orders and stock stay as they are. */
export async function closePickListAction(input: z.input<typeof pickListCloseSchema>): Promise<ActionResultWith<Closed>> {
  const guard = await guardTenantAction("orders.fulfil", "pick_list.close");
  if (!guard.ok) return guard.failure;
  const parsed = pickListCloseSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PICKERS);
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_pick_list_close(${v.pickListId}::uuid, ${v.status}) as r`);
      const r = rpcDto<Closed>(rows[0]?.r, "rpc_pick_list_close");
      if (!r.replayed) {
        await logAction(tx, {
          action: v.status === "completed" ? AUDIT_ACTIONS.pickListCompleted : AUDIT_ACTIONS.pickListCancelled, entityType: "pick_list", entityId: r.pickListId,
          summary: `Pick list ${r.pickListNumber} ${v.status}`, before: { status: "open" }, after: { status: v.status }, metadata: { pick_list_number: r.pickListNumber },
        });
      }
      return r;
    });
    revalidatePath("/logistics");
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "pick-list-close");
  }
}
