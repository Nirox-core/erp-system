"use server";

import { sql, type SQL } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/rbac";
import { assertFresh, invalidInput, requireRoleLocked, StaleRecordError } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import type { DbTimestamp } from "@/lib/db/timestamps";
import { marketplaceFailure } from "@/lib/marketplace/action-helpers";
import type { PublishStockDTO } from "@/lib/marketplace/store-dto";
import { loadPublishStock } from "@/lib/marketplace/store-queries";
import { parseStoreRef } from "@/lib/marketplace/store-ref";
import {
  manualStoreArchiveSchema,
  manualStoreCreateSchema,
  manualStoreUpdateSchema,
  publishStockSchema,
  storeListingBulkSchema,
  storeListingSaveSchema,
} from "@/lib/marketplace/store-schemas";

/**
 * My stores and hand listings: verified session + listings.manage, Zod, tenant transaction, role re-read under lock, one
 * action-log row in the same transaction. Nothing here talks to a marketplace or changes stock.
 */
const WRITERS = PERMISSIONS["listings.manage"];

function revalidateStores(): void {
  revalidatePath("/integrations/stores");
  revalidatePath("/catalog");
  revalidatePath("/orders");
}

const notFound = (what: string) => Object.assign(new Error(`${what} not found`), { code: "OM002" });

type StoreRow = { id: string; name: string; url: string | null; deleted_at: DbTimestamp | null; updated_at: DbTimestamp };

async function lockStore(tx: DbTx, storeId: string, expectedUpdatedAt: string): Promise<StoreRow> {
  const rows = await tx.execute<StoreRow>(sql`
    select id, name, url, deleted_at, updated_at from public.manual_stores where id = ${storeId}::uuid for update`);
  const row = rows[0];
  if (!row) throw notFound("Store");
  assertFresh(row.updated_at, expectedUpdatedAt);
  return row;
}

// "" for an empty link: the audit redaction in SQL stores a null as {}.
const storeAudit = (s: { name: string; url: string | null }) => ({ name: s.name, url: s.url ?? "" });

export async function createManualStoreAction(input: z.input<typeof manualStoreCreateSchema>): Promise<ActionResultWith<{ storeId: string }>> {
  const guard = await guardTenantAction("listings.manage", "stores.create");
  if (!guard.ok) return guard.failure;
  const parsed = manualStoreCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const storeId = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.manual_stores (tenant_id, name, url) values (app.current_tenant_id(), ${v.name}, ${v.url}) returning id`);
      const id = rows[0]?.id;
      if (!id) throw new Error("Store insert returned no row");
      await logAction(tx, {
        action: AUDIT_ACTIONS.storeCreated,
        entityType: "manual_store",
        entityId: id,
        summary: `Store added: ${v.name}`,
        after: storeAudit(v),
      });
      return id;
    });
    revalidateStores();
    return { ok: true, data: { storeId } };
  } catch (err) {
    return marketplaceFailure(err, "store-create");
  }
}

export async function updateManualStoreAction(input: z.input<typeof manualStoreUpdateSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("listings.manage", "stores.update");
  if (!guard.ok) return guard.failure;
  const parsed = manualStoreUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const before = await lockStore(tx, v.storeId, v.expectedUpdatedAt);
      if (before.name === v.name && before.url === v.url) return;
      await tx.execute(sql`update public.manual_stores set name = ${v.name}, url = ${v.url} where id = ${v.storeId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.storeUpdated,
        entityType: "manual_store",
        entityId: v.storeId,
        summary: `Store updated: ${v.name}`,
        before: storeAudit(before),
        after: storeAudit(v),
      });
    });
    revalidateStores();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "store-update");
  }
}

/** Archive (soft delete) or bring back. Its orders and ticks stay either way. */
export async function archiveManualStoreAction(input: z.input<typeof manualStoreArchiveSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("listings.manage", "stores.archive");
  if (!guard.ok) return guard.failure;
  const parsed = manualStoreArchiveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const before = await lockStore(tx, v.storeId, v.expectedUpdatedAt);
      if ((before.deleted_at !== null) === v.archived) return;
      await tx.execute(sql`
        update public.manual_stores set is_active = ${!v.archived}, deleted_at = ${v.archived ? sql`now()` : sql`null`}
        where id = ${v.storeId}::uuid`);
      await logAction(tx, {
        action: v.archived ? AUDIT_ACTIONS.storeArchived : AUDIT_ACTIONS.storeRestored,
        entityType: "manual_store",
        entityId: v.storeId,
        summary: `Store ${v.archived ? "archived" : "restored"}: ${before.name}`,
        before: { archived: !v.archived },
        after: { archived: v.archived },
      });
    });
    revalidateStores();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "store-archive");
  }
}

/** The store's id columns and its name for the log; refuses a store of another workspace or an archived one. */
async function resolveStore(tx: DbTx, ref: string): Promise<{ column: SQL; id: string; name: string }> {
  const { kind, id } = parseStoreRef(ref);
  const rows =
    kind === "manual"
      ? await tx.execute<{ name: string; archived: boolean }>(sql`
          select name, deleted_at is not null as archived from public.manual_stores where id = ${id}::uuid for share`)
      : await tx.execute<{ name: string; archived: boolean }>(sql`
          select coalesce(display_name, channel || ' ' || region) as name, false as archived
          from public.channel_connections where id = ${id}::uuid and channel <> 'pos'`);
  const row = rows[0];
  if (!row) throw notFound("Store");
  if (row.archived) throw Object.assign(new Error("Store is archived"), { code: "OM043", detail: "store_archived" });
  return { column: kind === "manual" ? sql`manual_store_id` : sql`channel_connection_id`, id, name: row.name };
}

export async function saveStoreListingAction(input: z.input<typeof storeListingSaveSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("listings.manage", "stores.listing.save");
  if (!guard.ok) return guard.failure;
  const parsed = storeListingSaveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const store = await resolveStore(tx, v.store);
      const products = await tx.execute<{ sku: string }>(sql`
        select sku from public.products where id = ${v.productId}::uuid and deleted_at is null for share`);
      const sku = products[0]?.sku;
      if (!sku) throw notFound("Product");
      const existing = await tx.execute<{ id: string; is_listed: boolean; item_url: string | null; website_qty: number | null; updated_at: DbTimestamp }>(sql`
        select id, is_listed, item_url, website_qty, updated_at from public.store_listings
        where product_id = ${v.productId}::uuid and ${store.column} = ${store.id}::uuid for update`);
      const before = existing[0];
      if (before) {
        if (v.expectedUpdatedAt === null) throw new StaleRecordError();
        assertFresh(before.updated_at, v.expectedUpdatedAt);
        // Saving the same quantity again is a new check, so the date always moves.
        await tx.execute(sql`
          update public.store_listings
          set is_listed = ${v.listed}, item_url = ${v.itemUrl}, website_qty = ${v.websiteQty}, last_checked_at = clock_timestamp()
          where id = ${before.id}::uuid`);
      } else {
        await tx.execute(sql`
          insert into public.store_listings (tenant_id, product_id, ${store.column}, is_listed, item_url, website_qty)
          values (app.current_tenant_id(), ${v.productId}::uuid, ${store.id}::uuid, ${v.listed}, ${v.itemUrl}, ${v.websiteQty})`);
      }
      const audit = (l: { listed: boolean; url: string | null; qty: number | null }) => ({ listed: l.listed, item_url: l.url ?? "", website_qty: l.qty ?? "" });
      await logAction(tx, {
        action: AUDIT_ACTIONS.storeListingSaved,
        entityType: "product",
        entityId: v.productId,
        summary: `${sku} ${v.listed ? "listed" : "not listed"} on ${store.name}`,
        before: before ? audit({ listed: before.is_listed, url: before.item_url, qty: before.website_qty }) : undefined,
        after: audit({ listed: v.listed, url: v.itemUrl, qty: v.websiteQty }),
        metadata: { store: v.store, store_name: store.name, sku },
      });
    });
    revalidateStores();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "store-listing-save");
  }
}

/** Ticks or unticks the given SKUs on one store. Sibling variants are touched only when the user asked for all variants. */
export async function setStoreListedAction(input: z.input<typeof storeListingBulkSchema>): Promise<ActionResultWith<{ changed: number }>> {
  const guard = await guardTenantAction("listings.manage", "stores.listing.bulk");
  if (!guard.ok) return guard.failure;
  const parsed = storeListingBulkSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const ids = [...new Set(v.productIds.map((id) => id.toLowerCase()))];
  const uuids = (list: string[]) => sql.join(list.map((id) => sql`${id}::uuid`), sql`, `);
  try {
    const changed = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const store = await resolveStore(tx, v.store);
      // Fixed lock order, so overlapping bulk changes wait for each other instead of deadlocking.
      const products = await tx.execute<{ id: string; sku: string }>(sql`
        select p.id, p.sku from public.products p
        where p.deleted_at is null and (p.id in (${uuids(ids)}) ${
          v.includeVariants
            ? sql`or coalesce(p.variant_of, p.id) in (select coalesce(s.variant_of, s.id) from public.products s where s.id in (${uuids(ids)}))`
            : sql``
        })
        order by p.id for share`);
      const found = new Set(products.map((p) => p.id));
      if (ids.some((id) => !found.has(id))) throw notFound("Product");
      const targets = uuids(products.map((p) => p.id));
      const rows = v.listed
        ? await tx.execute<{ product_id: string }>(sql`
            insert into public.store_listings (tenant_id, product_id, ${store.column}, is_listed)
            select p.tenant_id, p.id, ${store.id}::uuid, true from public.products p where p.id in (${targets}) order by p.id
            on conflict (tenant_id, ${store.column}, product_id) where ${store.column} is not null
            do update set is_listed = true where not store_listings.is_listed
            returning product_id`)
        : await tx.execute<{ product_id: string }>(sql`
            update public.store_listings set is_listed = false
            where ${store.column} = ${store.id}::uuid and is_listed and product_id in (${targets})
            returning product_id`);
      if (rows.length === 0) return 0;
      const touched = new Set(rows.map((r) => r.product_id));
      await logAction(tx, {
        action: AUDIT_ACTIONS.storeListingBulkSet,
        entityType: "product",
        summary: `${rows.length} SKU(s) marked ${v.listed ? "listed" : "not listed"} on ${store.name}`,
        after: { listed: v.listed, skus: products.filter((p) => touched.has(p.id)).map((p) => p.sku).slice(0, 200) },
        metadata: { store: v.store, store_name: store.name, count: rows.length, all_variants: v.includeVariants },
      });
      return rows.length;
    });
    revalidateStores();
    return { ok: true, data: { changed } };
  } catch (err) {
    return marketplaceFailure(err, "store-listing-bulk");
  }
}

/** Stock behind each channel of the publish wizard (read only). */
export async function getPublishStockAction(input: z.input<typeof publishStockSchema>): Promise<ActionResultWith<PublishStockDTO>> {
  const guard = await guardTenantAction("listings.manage", "stores.publish_stock");
  if (!guard.ok) return guard.failure;
  const parsed = publishStockSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      return loadPublishStock(tx, parsed.data.productId);
    });
    return data ? { ok: true, data } : { ok: false, error: "not_found" };
  } catch (err) {
    return marketplaceFailure(err, "publish-stock");
  }
}
