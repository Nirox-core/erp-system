"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { CONNECTORS, connectorFor } from "@/adapters/marketplace/registry";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { assertFresh, invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { marketplaceFailure } from "@/lib/marketplace/action-helpers";
import { sealConnectionCredentials } from "@/lib/marketplace/credentials";
import type {
  ConnectionMutationResult,
  ConnectionStatus,
  EnqueueResult,
  ListingMutationResult,
  SandboxRunResult,
  SyncJobType,
} from "@/lib/marketplace/dto";
import {
  connectionCreateSchema,
  connectionRefSchema,
  connectionTestSchema,
  connectionUpdateSchema,
  credentialRotateSchema,
  listingDraftSchema,
  listingOperationSchema,
  listingRefSchema,
  listingUpdateSchema,
  parseConnectorCredentials,
  skuMappingDeleteSchema,
  skuMappingUpsertSchema,
  syncJobRetrySchema,
} from "@/lib/marketplace/schemas";
import { runSyncWorker } from "@/lib/sync/worker";
import type { MembershipRole } from "@/types";

/**
 * Phase 4 marketplace server actions. Every action: verified session + RBAC permission
 * (guardTenantAction), Zod validation, tenant transaction (withTenant), role re-read under
 * FOR SHARE OF tm (requireRoleLocked), and one action-log row in the same transaction.
 * Credential values are encrypted here and never logged, returned, or echoed in errors.
 * No marketplace HTTP happens in these actions: work is queued for the sync worker.
 */
const WRITERS = ["tenant_admin", "operations_manager"] as const satisfies readonly MembershipRole[];

function revalidateIntegrations(): void {
  revalidatePath("/integrations");
  revalidatePath("/dashboard");
}

function serverKey(prefix: string): string {
  return `${prefix}-${randomUUID().replace(/-/g, "")}`;
}

async function currentTenantId(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ id: string | null }>(sql`select app.current_tenant_id()::text as id`);
  const id = rows[0]?.id;
  if (!id) throw Object.assign(new Error("No tenant context"), { code: "42501" });
  return id;
}

async function enqueue(
  tx: DbTx,
  jobType: SyncJobType,
  connectionId: string,
  listingId: string | null,
  key: string
): Promise<EnqueueResult> {
  const rows = await tx.execute<{ job_id: string; replayed: boolean }>(sql`
    select job_id, replayed from app.rpc_sync_enqueue(${jobType}, ${connectionId}::uuid, ${listingId}::uuid, ${key})`);
  const row = rows[0];
  if (!row) throw new Error("rpc_sync_enqueue returned no row");
  return { jobId: row.job_id, replayed: row.replayed };
}

/** Re-push stock for every live listing on a connection (after buffer / cap / source changes). */
async function requeueInventory(tx: DbTx, connectionId: string, mappingId: string | null = null): Promise<number> {
  // rpc_sync_enqueue is set-returning, so it cannot sit inside an aggregate: call it per row.
  const rows = await tx.execute<{ job_id: string }>(sql`
    select r.job_id
    from public.channel_listings l
    join public.channel_connections c on c.id = l.channel_connection_id and c.tenant_id = l.tenant_id
    cross join lateral app.rpc_sync_enqueue('inventory_push', l.channel_connection_id, l.id,
      'buf-' || replace(gen_random_uuid()::text, '-', '')) r
    where l.channel_connection_id = ${connectionId}::uuid and l.status = 'live'
      and c.status in ('connected', 'sandbox')
      and (${mappingId}::uuid is null or l.sku_mapping_id = ${mappingId}::uuid)`);
  return rows.length;
}

function credentialFieldErrors(fieldErrors: Record<string, string[]>) {
  return {
    ok: false as const,
    error: "invalid_input" as const,
    fieldErrors: Object.fromEntries(Object.entries(fieldErrors).map(([k, v]) => [`credentials.${k}`, v])),
  };
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------
export async function createChannelConnectionAction(
  input: z.input<typeof connectionCreateSchema>
): Promise<ActionResultWith<ConnectionMutationResult>> {
  const guard = await guardTenantAction("channels.manage", "marketplace.connection.create");
  if (!guard.ok) return guard.failure;
  const parsed = connectionCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const def = CONNECTORS[v.connectorId];

  let credentials: Record<string, string> | null = null;
  if (v.mode === "live") {
    const creds = parseConnectorCredentials(v.connectorId, v.credentials ?? {});
    if (!creds.ok) return credentialFieldErrors(creds.fieldErrors);
    credentials = creds.values;
  }

  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const tenantId = await currentTenantId(tx);
      const connectionId = randomUUID();
      const sealed = credentials
        ? sealConnectionCredentials({ tenantId, connectionId, channel: def.family, connectorId: v.connectorId, values: credentials })
        : null;
      const rows = await tx.execute<{ status: ConnectionStatus }>(sql`
        insert into public.channel_connections (
          id, tenant_id, channel, region, sandbox, display_name, external_account_ref,
          credentials_ciphertext, credentials_key_version, credentials_preview, credentials_updated_at,
          buffer_stock, max_listing_qty, inventory_sync_enabled, stock_warehouse_ids
        ) values (
          ${connectionId}::uuid, ${tenantId}::uuid, ${def.family}, ${v.region}, ${v.mode === "sandbox"},
          ${v.displayName ?? null}, ${sealed?.accountRef ?? null},
          case when ${sealed?.ciphertextHex ?? null}::text is null then null else decode(${sealed?.ciphertextHex ?? null}::text, 'hex') end,
          ${sealed?.keyVersion ?? null}::smallint, ${JSON.stringify(sealed?.preview ?? {})}::jsonb,
          ${sealed ? new Date().toISOString() : null}::timestamptz,
          ${v.bufferStock}, ${v.maxListingQty}, ${v.inventorySyncEnabled},
          ${`{${v.stockWarehouseIds.join(",")}}`}::uuid[]
        )
        returning status`);
      const status = rows[0]?.status ?? "pending";
      // Live keys are verified asynchronously (never in this request).
      const test = v.mode === "live" ? await enqueue(tx, "connection_test", connectionId, null, serverKey("ct")) : null;
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceConnectionCreated,
        entityType: "channel_connection",
        entityId: connectionId,
        summary: `Connected ${v.connectorId} (${v.region}, ${v.mode})`,
        after: {
          channel: def.family,
          region: v.region,
          mode: v.mode,
          display_name: v.displayName ?? null,
          buffer_stock: v.bufferStock,
          max_listing_qty: v.maxListingQty,
          inventory_sync_enabled: v.inventorySyncEnabled,
          stock_warehouse_ids: v.stockWarehouseIds,
        },
        metadata: { connector: v.connectorId, fields_provided: credentials ? Object.keys(credentials) : [] },
      });
      return { connectionId, status, testJobId: test?.jobId ?? null };
    });
    revalidateIntegrations();
    return { ok: true, data };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-connection-create");
  }
}

type ConnectionLockRow = {
  channel: string;
  region: string;
  sandbox: boolean;
  status: ConnectionStatus;
  display_name: string | null;
  buffer_stock: number;
  max_listing_qty: number | null;
  inventory_sync_enabled: boolean;
  stock_warehouse_ids: string[];
  updated_at: string;
};

async function lockConnection(tx: DbTx, connectionId: string): Promise<ConnectionLockRow | null> {
  const rows = await tx.execute<ConnectionLockRow>(sql`
    select channel, region, sandbox, status, display_name, buffer_stock, max_listing_qty, inventory_sync_enabled,
           stock_warehouse_ids, updated_at
    from public.channel_connections where id = ${connectionId}::uuid
    for update`);
  return rows[0] ?? null;
}

/** A queued or running publish / update / deactivate sends what the listing holds: it must not change under the job. */
async function hasListingJobInFlight(tx: DbTx, listingId: string): Promise<boolean> {
  const rows = await tx.execute(sql`
    select 1 from public.sync_jobs
    where listing_id = ${listingId}::uuid and status in ('queued', 'running')
      and job_type in ('listing_publish', 'listing_update', 'listing_deactivate') limit 1`);
  return rows.length > 0;
}

function listingBusy(): Error {
  return Object.assign(new Error("listing has a pending marketplace operation"), { code: "OM031", detail: "listing_busy" });
}

function notFound(): Error {
  return Object.assign(new Error("not found"), { code: "OM002" });
}

export async function updateChannelConnectionAction(
  input: z.input<typeof connectionUpdateSchema>
): Promise<ActionResult> {
  const guard = await guardTenantAction("channels.manage", "marketplace.connection.update");
  if (!guard.ok) return guard.failure;
  const parsed = connectionUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const before = await lockConnection(tx, v.connectionId);
      if (!before) throw notFound();
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      const after = {
        display_name: v.displayName === undefined ? before.display_name : v.displayName,
        buffer_stock: v.bufferStock ?? before.buffer_stock,
        max_listing_qty: v.maxListingQty === undefined ? before.max_listing_qty : v.maxListingQty,
        inventory_sync_enabled: v.inventorySyncEnabled ?? before.inventory_sync_enabled,
        stock_warehouse_ids: v.stockWarehouseIds ?? before.stock_warehouse_ids,
      };
      await tx.execute(sql`
        update public.channel_connections
        set display_name = ${after.display_name}, buffer_stock = ${after.buffer_stock},
            max_listing_qty = ${after.max_listing_qty}, inventory_sync_enabled = ${after.inventory_sync_enabled},
            stock_warehouse_ids = ${`{${after.stock_warehouse_ids.join(",")}}`}::uuid[]
        where id = ${v.connectionId}::uuid`);
      const stockRulesChanged =
        after.buffer_stock !== before.buffer_stock ||
        after.max_listing_qty !== before.max_listing_qty ||
        (after.inventory_sync_enabled && !before.inventory_sync_enabled) ||
        after.stock_warehouse_ids.join(",") !== before.stock_warehouse_ids.join(",");
      const requeued = stockRulesChanged && after.inventory_sync_enabled ? await requeueInventory(tx, v.connectionId) : 0;
      await logAction(tx, {
        action: stockRulesChanged ? AUDIT_ACTIONS.marketplaceBufferRuleUpdated : AUDIT_ACTIONS.marketplaceConnectionUpdated,
        entityType: "channel_connection",
        entityId: v.connectionId,
        before: {
          display_name: before.display_name,
          buffer_stock: before.buffer_stock,
          max_listing_qty: before.max_listing_qty,
          inventory_sync_enabled: before.inventory_sync_enabled,
          stock_warehouse_ids: before.stock_warehouse_ids,
        },
        after,
        metadata: { inventory_pushes_queued: requeued },
      });
    });
    revalidateIntegrations();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-connection-update");
  }
}

/** Replace a live connection's keys (also the reconnect path after a disconnect). */
export async function rotateChannelCredentialsAction(
  input: z.input<typeof credentialRotateSchema>
): Promise<ActionResultWith<ConnectionMutationResult>> {
  const guard = await guardTenantAction("channels.manage", "marketplace.connection.rotate_keys");
  if (!guard.ok) return guard.failure;
  const parsed = credentialRotateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const row = await lockConnection(tx, v.connectionId);
      if (!row) throw notFound();
      assertFresh(row.updated_at, v.expectedUpdatedAt);
      const connectorId = connectorFor(row.channel, row.region);
      if (row.sandbox || !connectorId) {
        throw Object.assign(new Error("connection has no keys"), { code: "OM030", detail: "not_syncable" });
      }
      const creds = parseConnectorCredentials(connectorId, v.credentials);
      if (!creds.ok) return { fieldErrors: creds.fieldErrors } as const;
      const tenantId = await currentTenantId(tx);
      const sealed = sealConnectionCredentials({
        tenantId,
        connectionId: v.connectionId,
        channel: row.channel,
        connectorId,
        values: creds.values,
      });
      await tx.execute(sql`
        update public.channel_connections
        set credentials_ciphertext = decode(${sealed.ciphertextHex}, 'hex'),
            credentials_key_version = ${sealed.keyVersion}::smallint,
            credentials_preview = ${JSON.stringify(sealed.preview)}::jsonb,
            credentials_updated_at = now(),
            external_account_ref = ${sealed.accountRef},
            status = 'pending'
        where id = ${v.connectionId}::uuid`);
      const test = await enqueue(tx, "connection_test", v.connectionId, null, serverKey("ct"));
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceCredentialUpdated,
        entityType: "channel_connection",
        entityId: v.connectionId,
        summary: `Replaced access keys for ${connectorId}`,
        before: { status: row.status },
        after: { status: "pending" },
        metadata: { connector: connectorId, fields_rotated: Object.keys(creds.values), key_version: sealed.keyVersion },
      });
      return { connectionId: v.connectionId, status: "pending" as ConnectionStatus, testJobId: test.jobId };
    });
    if ("fieldErrors" in data && data.fieldErrors) return credentialFieldErrors(data.fieldErrors);
    revalidateIntegrations();
    return { ok: true, data };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-connection-rotate");
  }
}

export async function testChannelConnectionAction(
  input: z.input<typeof connectionTestSchema>
): Promise<ActionResultWith<EnqueueResult>> {
  const guard = await guardTenantAction("channels.manage", "marketplace.connection.test");
  if (!guard.ok) return guard.failure;
  const parsed = connectionTestSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const result = await enqueue(tx, "connection_test", v.connectionId, null, v.idempotencyKey);
      if (!result.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.marketplaceConnectionTestQueued,
          entityType: "channel_connection",
          entityId: v.connectionId,
          metadata: { job_id: result.jobId },
        });
      }
      return result;
    });
    revalidateIntegrations();
    return { ok: true, data };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-connection-test");
  }
}

export async function disconnectChannelAction(input: z.input<typeof connectionRefSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("channels.manage", "marketplace.connection.disconnect");
  if (!guard.ok) return guard.failure;
  const parsed = connectionRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const before = await tx.execute<{ status: string }>(sql`
        select status from public.channel_connections where id = ${v.connectionId}::uuid`);
      if (!before[0]) throw notFound();
      const rows = await tx.execute<{ cancelled: number }>(sql`
        select app.rpc_channel_disconnect(${v.connectionId}::uuid) as cancelled`);
      if (before[0].status !== "disconnected") {
        await logAction(tx, {
          action: AUDIT_ACTIONS.marketplaceConnectionDisconnected,
          entityType: "channel_connection",
          entityId: v.connectionId,
          before: { status: before[0].status },
          after: { status: "disconnected", keys_wiped: true },
          metadata: { jobs_cancelled: rows[0]?.cancelled ?? 0 },
        });
      }
    });
    revalidateIntegrations();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-connection-disconnect");
  }
}

export async function removeChannelConnectionAction(input: z.input<typeof connectionRefSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("channels.manage", "marketplace.connection.remove");
  if (!guard.ok) return guard.failure;
  const parsed = connectionRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const rows = await tx.execute<{ channel: string; region: string; sandbox: boolean }>(sql`
        delete from public.channel_connections where id = ${v.connectionId}::uuid
        returning channel, region, sandbox`);
      const row = rows[0];
      if (!row) throw notFound();
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceConnectionRemoved,
        entityType: "channel_connection",
        entityId: v.connectionId,
        before: { channel: row.channel, region: row.region, mode: row.sandbox ? "sandbox" : "live" },
      });
    });
    revalidateIntegrations();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-connection-remove");
  }
}

// ---------------------------------------------------------------------------
// SKU mappings
// ---------------------------------------------------------------------------
export async function saveSkuMappingAction(
  input: z.input<typeof skuMappingUpsertSchema>
): Promise<ActionResultWith<{ mappingId: string }>> {
  const guard = await guardTenantAction("listings.manage", "marketplace.sku_mapping.save");
  if (!guard.ok) return guard.failure;
  const parsed = skuMappingUpsertSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      if (v.mappingId) {
        // Listing first, then mapping: the order in which a finishing sync job locks them.
        await tx.execute(sql`select id from public.channel_listings where sku_mapping_id = ${v.mappingId}::uuid for update`);
        const prev = await tx.execute<{
          external_sku: string;
          external_listing_id: string | null;
          buffer_stock: number | null;
          max_listing_qty: number | null;
          inventory_sync_enabled: boolean;
          channel_connection_id: string;
          product_id: string;
        }>(sql`
          select external_sku, external_listing_id, buffer_stock, max_listing_qty, inventory_sync_enabled,
                 channel_connection_id, product_id
          from public.sku_mappings where id = ${v.mappingId}::uuid for update`);
        const before = prev[0];
        if (!before || before.channel_connection_id !== v.connectionId || before.product_id !== v.productId) throw notFound();
        await tx.execute(sql`
          update public.sku_mappings
          set external_sku = ${v.externalSku}, external_listing_id = ${v.externalListingId},
              buffer_stock = ${v.bufferStock}, max_listing_qty = ${v.maxListingQty},
              inventory_sync_enabled = ${v.inventorySyncEnabled}
          where id = ${v.mappingId}::uuid`);
        const stockChanged =
          before.buffer_stock !== v.bufferStock ||
          before.max_listing_qty !== v.maxListingQty ||
          (v.inventorySyncEnabled && !before.inventory_sync_enabled);
        const requeued = stockChanged && v.inventorySyncEnabled ? await requeueInventory(tx, v.connectionId, v.mappingId) : 0;
        await logAction(tx, {
          action: AUDIT_ACTIONS.marketplaceSkuMappingSaved,
          entityType: "sku_mapping",
          entityId: v.mappingId,
          before: {
            external_sku: before.external_sku,
            external_listing_id: before.external_listing_id,
            buffer_stock: before.buffer_stock,
            max_listing_qty: before.max_listing_qty,
            inventory_sync_enabled: before.inventory_sync_enabled,
          },
          after: {
            external_sku: v.externalSku,
            external_listing_id: v.externalListingId,
            buffer_stock: v.bufferStock,
            max_listing_qty: v.maxListingQty,
            inventory_sync_enabled: v.inventorySyncEnabled,
          },
          metadata: { connection_id: v.connectionId, product_id: v.productId, inventory_pushes_queued: requeued },
        });
        return { mappingId: v.mappingId };
      }
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku, external_listing_id,
                                         buffer_stock, max_listing_qty, inventory_sync_enabled)
        values (app.current_tenant_id(), ${v.productId}::uuid, ${v.connectionId}::uuid, ${v.externalSku},
                ${v.externalListingId}, ${v.bufferStock}, ${v.maxListingQty}, ${v.inventorySyncEnabled})
        returning id`);
      const id = rows[0]!.id;
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceSkuMappingSaved,
        entityType: "sku_mapping",
        entityId: id,
        after: {
          external_sku: v.externalSku,
          external_listing_id: v.externalListingId,
          buffer_stock: v.bufferStock,
          max_listing_qty: v.maxListingQty,
          inventory_sync_enabled: v.inventorySyncEnabled,
        },
        metadata: { connection_id: v.connectionId, product_id: v.productId },
      });
      return { mappingId: id };
    });
    revalidateIntegrations();
    return { ok: true, data };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-sku-mapping-save");
  }
}

export async function deleteSkuMappingAction(input: z.input<typeof skuMappingDeleteSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("listings.manage", "marketplace.sku_mapping.delete");
  if (!guard.ok) return guard.failure;
  const parsed = skuMappingDeleteSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      // Listing first: a finishing sync job locks it before its job row, and this delete cascades to both.
      const listings = await tx.execute<{ id: string }>(sql`
        select id from public.channel_listings where sku_mapping_id = ${v.mappingId}::uuid for update`);
      const running = listings[0] && (await tx.execute(sql`
        select 1 from public.sync_jobs where listing_id = ${listings[0].id}::uuid and status = 'running' limit 1`)).length > 0;
      if (running) throw listingBusy();
      const rows = await tx.execute<{ external_sku: string; channel_connection_id: string; product_id: string }>(sql`
        delete from public.sku_mappings where id = ${v.mappingId}::uuid
        returning external_sku, channel_connection_id, product_id`);
      const row = rows[0];
      if (!row) throw notFound();
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceSkuMappingDeleted,
        entityType: "sku_mapping",
        entityId: v.mappingId,
        before: { external_sku: row.external_sku },
        metadata: { connection_id: row.channel_connection_id, product_id: row.product_id },
      });
    });
    revalidateIntegrations();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-sku-mapping-delete");
  }
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------
/** Listing wizard save: reuses the product's mapping and unpublished listing on this connection, or creates them. */
export async function saveListingDraftAction(
  input: z.input<typeof listingDraftSchema>
): Promise<ActionResultWith<ListingMutationResult>> {
  const guard = await guardTenantAction("listings.manage", "marketplace.listing.save_draft");
  if (!guard.ok) return guard.failure;
  const parsed = listingDraftSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      // One listing per mapping: saving again (a retry, or a reopened wizard) edits the draft. What is queued or live is not touched here.
      // Listing first, then mapping: the order in which a finishing sync job locks them.
      const before = (await tx.execute<{ id: string; status: string; title: string | null; selling_price: string | null; mrp: string | null; currency: string | null; attributes: Record<string, unknown> }>(sql`
        select id, status, title, selling_price::text as selling_price, mrp::text as mrp, currency, attributes
        from public.channel_listings
        where channel_connection_id = ${v.connectionId}::uuid and product_id = ${v.productId}::uuid
        for update`))[0];
      const existing = await tx.execute<{ id: string; external_sku: string; buffer_stock: number | null; max_listing_qty: number | null }>(sql`
        select id, external_sku, buffer_stock, max_listing_qty from public.sku_mappings
        where channel_connection_id = ${v.connectionId}::uuid and product_id = ${v.productId}::uuid
        for update`);
      const mapping = existing[0];
      let mappingId = mapping?.id;
      // A retried update runs while the status still says "error", so its job is checked too.
      const inFlight = before && (await hasListingJobInFlight(tx, before.id));
      if (before && (inFlight || !["draft", "rejected", "error", "inactive"].includes(before.status))) {
        throw Object.assign(new Error("listing is already queued or live"), { code: "OM031", detail: "listing_active" });
      }
      if (mappingId) {
        // The mapping keeps its marketplace SKU: a listing under it may still be live, and orders are matched by it. It is
        // changed in the mapping drawer only. A blank buffer or cap keeps the mapping's own.
        await tx.execute(sql`
          update public.sku_mappings
          set buffer_stock = coalesce(${v.bufferStock}::int, buffer_stock),
              max_listing_qty = coalesce(${v.maxListingQty}::int, max_listing_qty)
          where id = ${mappingId}::uuid`);
      }
      if (!mappingId) {
        const rows = await tx.execute<{ id: string }>(sql`
          insert into public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku, buffer_stock, max_listing_qty)
          values (app.current_tenant_id(), ${v.productId}::uuid, ${v.connectionId}::uuid, ${v.externalSku},
                  ${v.bufferStock}, ${v.maxListingQty})
          returning id`);
        mappingId = rows[0]!.id;
      }
      // product_id / channel_connection_id are re-derived from the mapping by the DB guard.
      const rows = await tx.execute<{ id: string }>(before ? sql`
        update public.channel_listings
        set title = ${v.title}, selling_price = ${v.sellingPrice}::numeric, mrp = ${v.mrp}::numeric,
            currency = ${v.currency}, attributes = ${JSON.stringify(v.attributes)}::jsonb
        where id = ${before.id}::uuid
        returning id` : sql`
        insert into public.channel_listings (tenant_id, sku_mapping_id, channel_connection_id, product_id, title,
                                             selling_price, mrp, currency, attributes)
        values (app.current_tenant_id(), ${mappingId}::uuid, ${v.connectionId}::uuid, ${v.productId}::uuid, ${v.title},
                ${v.sellingPrice}::numeric, ${v.mrp}::numeric, ${v.currency}, ${JSON.stringify(v.attributes)}::jsonb)
        returning id`);
      const listingId = rows[0]!.id;
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceListingSaved,
        entityType: "channel_listing",
        entityId: listingId,
        before: mapping && {
          ...before,
          external_sku: mapping.external_sku,
          buffer_stock: mapping.buffer_stock,
          max_listing_qty: mapping.max_listing_qty,
        },
        after: {
          external_sku: mapping?.external_sku ?? v.externalSku,
          buffer_stock: v.bufferStock ?? mapping?.buffer_stock ?? null,
          max_listing_qty: v.maxListingQty ?? mapping?.max_listing_qty ?? null,
          title: v.title,
          selling_price: v.sellingPrice,
          mrp: v.mrp,
          currency: v.currency,
          attributes: v.attributes,
        },
        metadata: { connection_id: v.connectionId, product_id: v.productId, sku_mapping_id: mappingId },
      });
      return { listingId, skuMappingId: mappingId, replaced: before !== undefined };
    });
    revalidateIntegrations();
    return { ok: true, data };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-listing-save");
  }
}

export async function updateListingAction(input: z.input<typeof listingUpdateSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("listings.manage", "marketplace.listing.update");
  if (!guard.ok) return guard.failure;
  const parsed = listingUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const prev = await tx.execute<{
        title: string | null;
        selling_price: string | null;
        mrp: string | null;
        currency: string | null;
        attributes: Record<string, unknown>;
        updated_at: string;
      }>(sql`
        select title, selling_price::text as selling_price, mrp::text as mrp, currency, attributes, updated_at
        from public.channel_listings where id = ${v.listingId}::uuid for update`);
      const before = prev[0];
      if (!before) throw notFound();
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      if (await hasListingJobInFlight(tx, v.listingId)) {
        throw listingBusy();
      }
      await tx.execute(sql`
        update public.channel_listings
        set title = ${v.title}, selling_price = ${v.sellingPrice}::numeric, mrp = ${v.mrp}::numeric,
            currency = ${v.currency}, attributes = ${JSON.stringify(v.attributes)}::jsonb
        where id = ${v.listingId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceListingSaved,
        entityType: "channel_listing",
        entityId: v.listingId,
        before,
        after: { title: v.title, selling_price: v.sellingPrice, mrp: v.mrp, currency: v.currency, attributes: v.attributes },
      });
    });
    revalidateIntegrations();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-listing-update");
  }
}

export async function deleteListingAction(input: z.input<typeof listingRefSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("listings.manage", "marketplace.listing.delete");
  if (!guard.ok) return guard.failure;
  const parsed = listingRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      const rows = await tx.execute<{ status: string; channel_connection_id: string; product_id: string }>(sql`
        delete from public.channel_listings where id = ${v.listingId}::uuid
        returning status, channel_connection_id, product_id`);
      const row = rows[0];
      if (!row) throw notFound();
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceListingDeleted,
        entityType: "channel_listing",
        entityId: v.listingId,
        before: { status: row.status },
        metadata: { connection_id: row.channel_connection_id, product_id: row.product_id },
      });
    });
    revalidateIntegrations();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-listing-delete");
  }
}

const LISTING_JOBS = {
  publish: { jobType: "listing_publish", action: AUDIT_ACTIONS.marketplaceListingPublished, target: "marketplace.listing.publish" },
  update: { jobType: "listing_update", action: AUDIT_ACTIONS.marketplaceListingUpdateQueued, target: "marketplace.listing.push_update" },
  deactivate: { jobType: "listing_deactivate", action: AUDIT_ACTIONS.marketplaceListingDeactivated, target: "marketplace.listing.deactivate" },
  inventory: { jobType: "inventory_push", action: AUDIT_ACTIONS.marketplaceInventoryPushQueued, target: "marketplace.listing.push_inventory" },
} as const;

/**
 * A refused or failed listing is sent as an update while the item is up at the marketplace and as a publish when it is not,
 * from the wizard and from "Send again" alike: a second create would overwrite the marketplace stock. A replayed key keeps
 * the kind it was queued with. The RPC enforces the same rule under a lock.
 */
async function sendKind(
  tx: DbTx,
  kind: "publish" | "update",
  listing: { id: string; status: string; on_channel: boolean },
  idempotencyKey: string
): Promise<"publish" | "update"> {
  const replay = await tx.execute<{ job_type: string }>(sql`
    select job_type from public.sync_jobs
    where idempotency_key = ${idempotencyKey} and listing_id = ${listing.id}::uuid and job_type in ('listing_publish', 'listing_update')`);
  if (replay[0]) return replay[0].job_type === "listing_publish" ? "publish" : "update";
  if (listing.status !== "rejected" && listing.status !== "error") return kind;
  return listing.on_channel ? "update" : "publish";
}

async function listingOperation(
  kind: keyof typeof LISTING_JOBS,
  input: z.input<typeof listingOperationSchema>
): Promise<ActionResultWith<EnqueueResult>> {
  const guard = await guardTenantAction("listings.manage", LISTING_JOBS[kind].target);
  if (!guard.ok) return guard.failure;
  const parsed = listingOperationSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ id: string; channel_connection_id: string; status: string; on_channel: boolean }>(sql`
        select id, channel_connection_id, status, on_channel from public.channel_listings where id = ${v.listingId}::uuid`);
      const listing = rows[0];
      if (!listing) throw notFound();
      const op = LISTING_JOBS[kind === "publish" || kind === "update" ? await sendKind(tx, kind, listing, v.idempotencyKey) : kind];
      const result = await enqueue(tx, op.jobType, listing.channel_connection_id, v.listingId, v.idempotencyKey);
      if (!result.replayed) {
        await logAction(tx, {
          action: op.action,
          entityType: "channel_listing",
          entityId: v.listingId,
          before: { status: listing.status },
          metadata: { job_id: result.jobId, connection_id: listing.channel_connection_id },
        });
      }
      return result;
    });
    revalidateIntegrations();
    return { ok: true, data };
  } catch (err) {
    return marketplaceFailure(err, `marketplace-listing-${kind}`);
  }
}

export async function publishListingAction(input: z.input<typeof listingOperationSchema>) {
  return listingOperation("publish", input);
}

export async function queueListingUpdateAction(input: z.input<typeof listingOperationSchema>) {
  return listingOperation("update", input);
}

export async function deactivateListingAction(input: z.input<typeof listingOperationSchema>) {
  return listingOperation("deactivate", input);
}

export async function pushListingInventoryAction(input: z.input<typeof listingOperationSchema>) {
  return listingOperation("inventory", input);
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------
export async function retrySyncJobAction(input: z.input<typeof syncJobRetrySchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("channels.manage", "marketplace.sync_job.retry");
  if (!guard.ok) return guard.failure;
  const parsed = syncJobRetrySchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const prev = await tx.execute<{ status: string; job_type: string; last_error_code: string | null }>(sql`
        select status, job_type, last_error_code from public.sync_jobs where id = ${v.jobId}::uuid`);
      if (!prev[0]) throw notFound();
      await tx.execute(sql`select app.rpc_sync_retry(${v.jobId}::uuid)`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceSyncJobRetried,
        entityType: "sync_job",
        entityId: v.jobId,
        before: { status: prev[0].status, last_error_code: prev[0].last_error_code },
        after: { status: "queued" },
        metadata: { job_type: prev[0].job_type },
      });
    });
    revalidateIntegrations();
    return { ok: true };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-sync-retry");
  }
}

/**
 * Sandbox Mode: process this workspace's queued sandbox jobs now (no marketplace HTTP; the
 * simulator runs in-process). Live jobs are never touched here; they wait for the cron worker.
 */
export async function runSandboxSyncAction(): Promise<ActionResultWith<SandboxRunResult>> {
  const guard = await guardTenantAction("channels.manage", "marketplace.sandbox.run");
  if (!guard.ok) return guard.failure;
  try {
    // DB-verified tenant (membership + role re-read) before handing the id to the worker.
    const tenantId = await withTenant(async (tx) => {
      await requireRoleLocked(tx, WRITERS);
      return currentTenantId(tx);
    });
    const summary = await runSyncWorker({ tenantId, sandboxOnly: true, limit: 25 });
    await withTenant((tx) =>
      logAction(tx, {
        action: AUDIT_ACTIONS.marketplaceSandboxSyncRun,
        entityType: "channel_connection",
        entityId: null,
        summary: `Processed ${summary.claimed} sandbox sync jobs`,
        metadata: { ...summary },
      })
    );
    revalidateIntegrations();
    return { ok: true, data: summary };
  } catch (err) {
    return marketplaceFailure(err, "marketplace-sandbox-run");
  }
}
