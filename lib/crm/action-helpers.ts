import "server-only";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { guardTenantAction } from "@/lib/auth/guards";
import { PERMISSIONS, type Permission } from "@/lib/auth/rbac";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionFailure, ActionResultWith } from "@/lib/db/errors";
import { ordersFailure } from "@/lib/orders/action-helpers";
import type { MembershipRole } from "@/types";

import { DiscountError } from "./price-core";

export function crmFailure(err: unknown, context: string): ActionFailure {
  if (err instanceof DiscountError) return { ok: false, error: "invalid_input", fieldErrors: { discount: ["discount_exceeds"] } };
  return ordersFailure(err, context);
}

/** Typed not-found / invalid-field errors, mapped the same way as our own database RAISEs. */
export const notFound = (field: string) => Object.assign(new Error(`${field} not found`), { code: "OM002", detail: field });
export const invalidField = (field: string) => Object.assign(new Error(`invalid ${field}`), { code: "22023", detail: field });

/**
 * One path for every 5B action: verified session + permission, Zod, tenant transaction, role
 * re-checked under lock, typed failure. `lock: false` is for read-only previews.
 */
export async function runCrmAction<S extends z.ZodTypeAny, T>(
  opts: { permission: Permission; target: string; schema: S; input: unknown; revalidate?: readonly string[]; lock?: boolean },
  fn: (tx: DbTx, value: z.output<S>, role: MembershipRole) => Promise<T>
): Promise<ActionResultWith<T>> {
  const guard = await guardTenantAction(opts.permission, opts.target);
  if (!guard.ok) return guard.failure;
  const parsed = opts.schema.safeParse(opts.input);
  if (!parsed.success) return invalidInput(parsed.error);
  let data: T;
  try {
    data = await withTenant(async (tx) => {
      const role =
        opts.lock === false
          ? await currentRole(tx, opts.permission)
          : await requireRoleLocked(tx, PERMISSIONS[opts.permission]);
      return fn(tx, parsed.data as z.output<S>, role);
    });
  } catch (err) {
    return crmFailure(err, opts.target);
  }
  for (const path of opts.revalidate ?? []) revalidatePath(path);
  return { ok: true, data };
}

async function currentRole(tx: DbTx, permission: Permission): Promise<MembershipRole> {
  const rows = await tx.execute<{ role: MembershipRole | null }>(sql`select app.current_role() as role`);
  const role = rows[0]?.role;
  if (!role || !(PERMISSIONS[permission] as readonly MembershipRole[]).includes(role)) {
    throw Object.assign(new Error("role not allowed"), { code: "42501" });
  }
  return role;
}
