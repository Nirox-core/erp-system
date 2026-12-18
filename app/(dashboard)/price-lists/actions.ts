"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { assertFresh } from "@/lib/catalog/action-helpers";
import { invalidField, notFound, runCrmAction } from "@/lib/crm/action-helpers";
import { priceListSaveSchema } from "@/lib/crm/schemas";
import type { ActionResultWith } from "@/lib/db/errors";

/**
 * Create / update a price list and (optionally) replace its quantity breaks in one transaction.
 * Quotes already priced keep their prices. Lists are deactivated, not deleted, because quotes refer
 * to them. A plan without the `price_lists` feature is refused by the database (OM054).
 */
export async function savePriceListAction(
  input: z.input<typeof priceListSaveSchema>
): Promise<ActionResultWith<{ id: string; itemCount: number | null }>> {
  return runCrmAction(
    { permission: "pricelists.manage", target: "pricelists.save", schema: priceListSaveSchema, input, revalidate: ["/crm/price-lists"] },
    async (tx, v) => {
      const id = v.id ?? randomUUID();
      const rows = v.id
        ? await tx.execute<{ name: string; currency: string; is_default: boolean; is_active: boolean; updated_at: string }>(sql`
            select name, currency::text as currency, is_default, is_active, updated_at
            from public.price_lists where id = ${id}::uuid for update
          `)
        : [];
      const before = rows[0] ?? null;
      if (v.id) {
        if (!before) throw notFound("id");
        assertFresh(before.updated_at, v.expectedUpdatedAt);
        if (before.currency.trim() !== v.currency) throw invalidField("currency");
      }
      if (v.isDefault) {
        await tx.execute(sql`
          update public.price_lists set is_default = false
          where tenant_id = app.current_tenant_id() and currency = ${v.currency} and is_default and id <> ${id}::uuid
        `);
      }
      if (before) {
        await tx.execute(sql`
          update public.price_lists set name = ${v.name}, description = ${v.description}, is_default = ${v.isDefault}, is_active = ${v.isActive}
          where id = ${id}::uuid
        `);
      } else {
        await tx.execute(sql`
          insert into public.price_lists (id, tenant_id, name, description, currency, is_default, is_active)
          values (${id}::uuid, app.current_tenant_id(), ${v.name}, ${v.description}, ${v.currency}, ${v.isDefault}, ${v.isActive})
        `);
      }
      if (v.items) {
        const items = JSON.stringify(v.items.map((i) => ({ product_id: i.productId, min_qty: i.minQty, unit_price: i.unitPrice })));
        await tx.execute(sql`delete from public.price_list_items where price_list_id = ${id}::uuid`);
        const inserted = await tx.execute<{ n: number }>(sql`
          with ins as (
            insert into public.price_list_items (tenant_id, price_list_id, product_id, min_qty, unit_price)
            select app.current_tenant_id(), ${id}::uuid, p.id, x.min_qty, x.unit_price
            from jsonb_to_recordset(${items}::jsonb) as x(product_id uuid, min_qty numeric, unit_price numeric)
            join public.products p on p.id = x.product_id and p.deleted_at is null
            returning 1
          ) select count(*)::int as n from ins
        `);
        // Foreign or deleted products do not join: refuse the whole save instead of dropping lines.
        if ((inserted[0]?.n ?? 0) !== v.items.length) throw notFound("items");
      }
      await logAction(tx, {
        action: before ? AUDIT_ACTIONS.crmPriceListUpdated : AUDIT_ACTIONS.crmPriceListCreated,
        entityType: "price_list",
        entityId: id,
        summary: `Price list ${v.name} ${before ? "updated" : "created"}`,
        before: before && { name: before.name, is_default: before.is_default, is_active: before.is_active },
        after: { name: v.name, is_default: v.isDefault, is_active: v.isActive, ...(v.items ? { tiers: v.items.length } : {}) },
        metadata: { currency: v.currency },
      });
      return { id, itemCount: v.items?.length ?? null };
    }
  );
}
