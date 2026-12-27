import "server-only";

import { sql } from "drizzle-orm";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { can } from "@/lib/auth/rbac";
import { CATALOG_WRITERS, requireRoleLocked } from "@/lib/catalog/action-helpers";
import type { DbTx } from "@/lib/db";
import { lockTaxCodes } from "@/lib/tax/codes";
import { normalizeTaxCode } from "@/lib/tax/engine";
import type { MembershipRole } from "@/types";

import { PricingError } from "./pricing-core";

type Requested = { productId: string | null; taxCode?: string | null; saveTaxCodeOnItem: boolean };

/**
 * "Also save this GST on the item", in the transaction of the bill. Call it before the bill's RPC: it refuses other roles
 * and takes the tax-code lock before any row lock. Then call the returned function after the RPC, unless that was a replay.
 * One audit row per item whose code really changed.
 */
export async function prepareTaxCodeSaves(tx: DbTx, role: MembershipRole, lines: readonly Requested[]): Promise<(document: string) => Promise<void>> {
  const wanted = new Map<string, string>();
  for (const line of lines) {
    if (!line.saveTaxCodeOnItem || !line.productId || !line.taxCode) continue;
    if (!can(role, "catalog.manage")) throw new PricingError("tax_code_save", "tax_code");
    const other = wanted.get(line.productId);
    if (other !== undefined && normalizeTaxCode(other) !== normalizeTaxCode(line.taxCode)) throw new PricingError("tax_code_conflict", "tax_code");
    wanted.set(line.productId, line.taxCode);
  }
  if (wanted.size === 0) return async () => undefined;
  await requireRoleLocked(tx, CATALOG_WRITERS);
  await lockTaxCodes(tx, "assign");
  return async (document) => {
    // Fixed lock order, so two bills with the same items wait for each other instead of deadlocking.
    for (const [productId, taxCode] of [...wanted].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const rows = await tx.execute<{ product_id: string; sku: string; old_code: string; new_code: string }>(
        sql`select * from app.product_tax_code_save(${productId}::uuid, ${taxCode})`
      );
      const saved = rows[0];
      if (!saved) continue;
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogProductUpdated,
        entityType: "product",
        entityId: saved.product_id,
        summary: `Tax code of ${saved.sku} saved from ${document}`,
        before: { tax_code: saved.old_code },
        after: { tax_code: saved.new_code },
      });
    }
  };
}
