"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { assertFresh, CATALOG_WRITERS, invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResultWith } from "@/lib/db/errors";
import { ordersFailure } from "@/lib/orders/action-helpers";
import { toRpcAddress } from "@/lib/orders/dto";
import { b2bAccountCreateSchema, b2bAccountDeleteSchema, b2bAccountUpdateSchema } from "@/lib/orders/schemas";

type B2bFields = z.infer<typeof b2bAccountCreateSchema>;

/** Validated input -> columns. tenant_id, id and created_by are never taken from the client. */
function columns(v: B2bFields) {
  return {
    name: v.name,
    legal_name: v.legalName,
    tax_id: v.taxId,
    tax_id_type: v.taxId ? v.taxIdType : null,
    email: v.email,
    phone: v.phone,
    billing_address: JSON.stringify(toRpcAddress(v.billingAddress)),
    shipping_address: JSON.stringify(toRpcAddress(v.shippingAddress)),
    country_code: v.countryCode,
    place_of_supply: v.placeOfSupply,
    currency: v.currency,
    credit_limit: v.creditLimit,
    credit_terms: v.creditTerms,
    credit_hold: v.creditHold,
    wholesale_tier: v.wholesaleTier,
    tax_exempt: v.taxExempt,
    notes: v.notes,
  };
}

type CreditSnapshot = { credit_limit: string | null; credit_terms: string; credit_hold: boolean };

async function logCreditChange(tx: DbTx, accountId: string, before: CreditSnapshot | null, after: CreditSnapshot) {
  const changed =
    !before ||
    before.credit_limit !== after.credit_limit ||
    before.credit_terms !== after.credit_terms ||
    before.credit_hold !== after.credit_hold;
  if (!changed || (!before && after.credit_limit === null && !after.credit_hold)) return;
  await logAction(tx, {
    action: AUDIT_ACTIONS.b2bCreditUpdated,
    entityType: "b2b_account",
    entityId: accountId,
    summary: "B2B credit terms changed",
    before,
    after,
  });
}

function revalidateB2b(): void {
  revalidatePath("/b2b");
  revalidatePath("/orders");
}

export async function createB2bAccountAction(
  input: z.input<typeof b2bAccountCreateSchema>
): Promise<ActionResultWith<{ accountId: string }>> {
  const guard = await guardTenantAction("b2b.manage", "b2b.account.create");
  if (!guard.ok) return guard.failure;
  const parsed = b2bAccountCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const c = columns(parsed.data);
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const id = randomUUID();
      await tx.execute(sql`
        insert into public.b2b_accounts (
          id, tenant_id, name, legal_name, tax_id, tax_id_type, email, phone, billing_address, shipping_address,
          country_code, place_of_supply, currency, credit_limit, credit_terms, credit_hold, wholesale_tier,
          tax_exempt, notes
        ) values (
          ${id}::uuid, app.current_tenant_id(), ${c.name}, ${c.legal_name}, ${c.tax_id}, ${c.tax_id_type}, ${c.email},
          ${c.phone}, ${c.billing_address}::jsonb, ${c.shipping_address}::jsonb, ${c.country_code}, ${c.place_of_supply},
          ${c.currency}, ${c.credit_limit}::numeric, ${c.credit_terms}, ${c.credit_hold}, ${c.wholesale_tier},
          ${c.tax_exempt}, ${c.notes}
        )
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.b2bAccountCreated,
        entityType: "b2b_account",
        entityId: id,
        summary: `B2B account ${c.name} created`,
        after: { name: c.name, tax_id: c.tax_id, country_code: c.country_code, currency: c.currency },
      });
      await logCreditChange(tx, id, null, {
        credit_limit: c.credit_limit,
        credit_terms: c.credit_terms,
        credit_hold: c.credit_hold,
      });
      return { accountId: id };
    });
    revalidateB2b();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "b2b-create");
  }
}

export async function updateB2bAccountAction(
  input: z.input<typeof b2bAccountUpdateSchema>
): Promise<ActionResultWith<{ accountId: string }>> {
  const guard = await guardTenantAction("b2b.manage", "b2b.account.update");
  if (!guard.ok) return guard.failure;
  const parsed = b2bAccountUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const { accountId, expectedUpdatedAt, ...fields } = parsed.data;
  const c = columns(fields);
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const rows = await tx.execute<CreditSnapshot & { name: string; tax_id: string | null; country_code: string | null; currency: string | null; updated_at: string }>(sql`
        select name, tax_id, country_code, currency, credit_limit::text as credit_limit, credit_terms, credit_hold, updated_at
        from public.b2b_accounts where id = ${accountId}::uuid and deleted_at is null for update
      `);
      const before = rows[0];
      if (!before) throw Object.assign(new Error("account not found"), { code: "OM002" });
      assertFresh(before.updated_at, expectedUpdatedAt);
      await tx.execute(sql`
        update public.b2b_accounts set
          name = ${c.name}, legal_name = ${c.legal_name}, tax_id = ${c.tax_id}, tax_id_type = ${c.tax_id_type},
          email = ${c.email}, phone = ${c.phone}, billing_address = ${c.billing_address}::jsonb,
          shipping_address = ${c.shipping_address}::jsonb, country_code = ${c.country_code},
          place_of_supply = ${c.place_of_supply}, currency = ${c.currency}, credit_limit = ${c.credit_limit}::numeric,
          credit_terms = ${c.credit_terms}, credit_hold = ${c.credit_hold}, wholesale_tier = ${c.wholesale_tier},
          tax_exempt = ${c.tax_exempt}, notes = ${c.notes}
        where id = ${accountId}::uuid
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.b2bAccountUpdated,
        entityType: "b2b_account",
        entityId: accountId,
        summary: `B2B account ${c.name} updated`,
        before: { name: before.name, tax_id: before.tax_id, country_code: before.country_code, currency: before.currency },
        after: { name: c.name, tax_id: c.tax_id, country_code: c.country_code, currency: c.currency },
      });
      const normalizedLimit = c.credit_limit === null ? null : (await normalizeNumeric(tx, c.credit_limit));
      await logCreditChange(
        tx,
        accountId,
        { credit_limit: before.credit_limit, credit_terms: before.credit_terms, credit_hold: before.credit_hold },
        { credit_limit: normalizedLimit, credit_terms: c.credit_terms, credit_hold: c.credit_hold }
      );
      return { accountId };
    });
    revalidateB2b();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "b2b-update");
  }
}

/** Compare credit limits as Postgres renders them ("5000" vs "5000.0000"). */
async function normalizeNumeric(tx: DbTx, value: string): Promise<string> {
  const rows = await tx.execute<{ v: string }>(sql`select (${value}::numeric(14,4))::text as v`);
  return rows[0]?.v ?? value;
}

/** Soft delete. Open (unpaid) invoices keep their snapshot; new orders can no longer use it. */
export async function deleteB2bAccountAction(
  input: z.input<typeof b2bAccountDeleteSchema>
): Promise<ActionResultWith<{ accountId: string }>> {
  const guard = await guardTenantAction("b2b.manage", "b2b.account.delete");
  if (!guard.ok) return guard.failure;
  const parsed = b2bAccountDeleteSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const rows = await tx.execute<{ name: string; updated_at: string }>(sql`
        select name, updated_at from public.b2b_accounts
        where id = ${v.accountId}::uuid and deleted_at is null for update
      `);
      const before = rows[0];
      if (!before) throw Object.assign(new Error("account not found"), { code: "OM002" });
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      await tx.execute(sql`update public.b2b_accounts set deleted_at = now() where id = ${v.accountId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.b2bAccountDeleted,
        entityType: "b2b_account",
        entityId: v.accountId,
        summary: `B2B account ${before.name} deleted`,
        before: { name: before.name },
      });
      return { accountId: v.accountId };
    });
    revalidateB2b();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "b2b-delete");
  }
}
