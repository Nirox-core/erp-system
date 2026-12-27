"use server";

import type { z } from "zod";

import { guardTenantAction, toActionFailure } from "@/lib/auth/guards";
import { invalidInput } from "@/lib/catalog/action-helpers";
import type { ProductMovementsPage } from "@/lib/catalog/dto";
import { CatalogForbiddenError, listProductMovements } from "@/lib/catalog/queries";
import { productMovementsSchema } from "@/lib/catalog/schemas";
import type { ActionResultWith } from "@/lib/db/errors";
import type { ProductBatchesResult } from "@/lib/inventory/dto";
import { listProductBatches } from "@/lib/inventory/queries";
import { productBatchFiltersSchema } from "@/lib/inventory/schemas";

/**
 * Batches of one product for the stock forms and the product drawer, loaded only when one of them is open.
 * Quantities and dates only, never a cost; RLS limits the rows to the caller's workspace.
 */
export async function loadProductBatchesAction(
  input: z.input<typeof productBatchFiltersSchema>
): Promise<ActionResultWith<ProductBatchesResult>> {
  const guard = await guardTenantAction("inventory.view", "inventory.batches");
  if (!guard.ok) return guard.failure;
  const parsed = productBatchFiltersSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    return { ok: true, data: await listProductBatches(parsed.data) };
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return { ok: false, error: "forbidden" };
    return toActionFailure(err, "inventory.batches");
  }
}

/** Stock movements of one product for the drawer's Inventory tab. Stock roles only: sales reps and viewers are refused. */
export async function loadProductMovementsAction(
  input: z.input<typeof productMovementsSchema>
): Promise<ActionResultWith<ProductMovementsPage>> {
  const guard = await guardTenantAction("inventory.ledger", "inventory.product_movements");
  if (!guard.ok) return guard.failure;
  const parsed = productMovementsSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    return { ok: true, data: await listProductMovements(parsed.data) };
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return { ok: false, error: "forbidden" };
    return toActionFailure(err, "inventory.product_movements");
  }
}
