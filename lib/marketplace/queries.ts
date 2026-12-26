import "server-only";

import { sql } from "drizzle-orm";

import { CONNECTORS, CONNECTOR_IDS, connectorFor } from "@/adapters/marketplace/registry";
import type { ValidationIssue } from "@/adapters/marketplace/types";
import { can, type Permission } from "@/lib/auth/rbac";
import { NoTenantSessionError, withTenant, type DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { isMembershipRole, type MembershipRole } from "@/types";

import type {
  ConnectionDTO,
  ConnectionStatus,
  ConnectorCatalogEntry,
  ListingDTO,
  ListingListResult,
  SkuMappingDTO,
  SyncHealthDTO,
  SyncJobDTO,
  SyncJobStatus,
  SyncJobType,
  SyncLogDTO,
} from "./dto";
import { parseListingStatus } from "./display";
import {
  listingFiltersSchema,
  syncJobFiltersSchema,
  syncLogFiltersSchema,
  type ListingFilters,
  type SyncJobFilters,
} from "./schemas";

export class MarketplaceForbiddenError extends Error {
  constructor(readonly permission: Permission) {
    super(`Missing permission: ${permission}`);
    this.name = "MarketplaceForbiddenError";
  }
}

export type MarketplaceReadContext = { role: MembershipRole; manager: boolean };

/**
 * Tenant transaction + DB-derived role. `manager` (channels.manage) decides whether account
 * references, masked key previews, and queue state are selected at all.
 */
export async function withMarketplaceRead<T>(
  permission: Permission,
  fn: (tx: DbTx, ctx: MarketplaceReadContext) => Promise<T>
): Promise<T> {
  try {
    return await withTenant(async (tx) => {
      const rows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
      const role = rows[0]?.role;
      if (!isMembershipRole(role) || !can(role, permission)) throw new MarketplaceForbiddenError(permission);
      return fn(tx, { role, manager: can(role, "channels.manage") });
    });
  } catch (err) {
    if (err instanceof NoTenantSessionError) throw new MarketplaceForbiddenError(permission);
    throw err;
  }
}

const iso = (v: DbTimestamp | null) => (v === null ? null : toIso(v));

function issues(value: unknown): ValidationIssue[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((i): i is Record<string, unknown> => typeof i === "object" && i !== null)
    .map((i) => ({
      code: typeof i.code === "string" ? i.code : "unknown",
      field: typeof i.field === "string" ? i.field : null,
      message: typeof i.message === "string" ? i.message : "",
    }));
}

function objectOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// ---------------------------------------------------------------------------
// Connections (explicit column list: credentials_ciphertext is not selectable by app_runtime)
// ---------------------------------------------------------------------------
type ConnectionRow = {
  id: string;
  channel: string;
  region: string;
  sandbox: boolean;
  status: string;
  display_name: string | null;
  external_account_ref: string | null;
  credentials_preview: unknown;
  credentials_set: boolean;
  credentials_updated_at: DbTimestamp | null;
  buffer_stock: number;
  max_listing_qty: number | null;
  inventory_sync_enabled: boolean;
  stock_warehouse_ids: string[] | null;
  last_sync_at: DbTimestamp | null;
  last_error_code: string | null;
  last_error_at: DbTimestamp | null;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};

const CONNECTION_COLUMNS = sql`
  c.id, c.channel, c.region, c.sandbox, c.status, c.display_name, c.external_account_ref,
  c.credentials_preview, (c.credentials_key_version is not null) as credentials_set, c.credentials_updated_at,
  c.buffer_stock, c.max_listing_qty, c.inventory_sync_enabled, c.stock_warehouse_ids, c.last_sync_at,
  c.last_error_code, c.last_error_at, c.created_at, c.updated_at`;

export function toConnectionDTO(row: ConnectionRow, manager: boolean): ConnectionDTO {
  const connectorId = connectorFor(row.channel, row.region);
  const preview = objectOrEmpty(row.credentials_preview);
  return {
    id: row.id,
    connectorId,
    channel: row.channel,
    region: row.region,
    mode: row.sandbox ? "sandbox" : "live",
    status: row.status as ConnectionStatus,
    displayName: row.display_name,
    syncable: connectorId !== null,
    bufferStock: row.buffer_stock,
    maxListingQty: row.max_listing_qty,
    inventorySyncEnabled: row.inventory_sync_enabled,
    stockWarehouseIds: row.stock_warehouse_ids ?? [],
    lastSyncAt: iso(row.last_sync_at),
    lastErrorCode: row.last_error_code,
    lastErrorAt: iso(row.last_error_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    accountRef: manager ? row.external_account_ref : null,
    credentialPreview: manager
      ? Object.fromEntries(Object.entries(preview).filter((e): e is [string, string] => typeof e[1] === "string"))
      : null,
    credentialsSet: manager ? row.credentials_set : null,
    credentialsUpdatedAt: manager ? iso(row.credentials_updated_at) : null,
  };
}

export async function loadConnection(tx: DbTx, id: string, manager: boolean): Promise<ConnectionDTO | null> {
  const rows = await tx.execute<ConnectionRow>(sql`
    select ${CONNECTION_COLUMNS} from public.channel_connections c where c.id = ${id}::uuid`);
  return rows[0] ? toConnectionDTO(rows[0], manager) : null;
}

export async function listChannelConnections(): Promise<ConnectionDTO[]> {
  return withMarketplaceRead("channels.view", async (tx, ctx) => {
    const rows = await tx.execute<ConnectionRow>(sql`
      select ${CONNECTION_COLUMNS} from public.channel_connections c order by c.channel, c.region, c.sandbox`);
    return rows.map((r) => toConnectionDTO(r, ctx.manager));
  });
}

export async function getChannelConnection(id: string): Promise<ConnectionDTO | null> {
  return withMarketplaceRead("channels.view", (tx, ctx) => loadConnection(tx, id, ctx.manager));
}

// ---------------------------------------------------------------------------
// SKU mappings
// ---------------------------------------------------------------------------
export async function listSkuMappings(connectionId: string): Promise<SkuMappingDTO[]> {
  return withMarketplaceRead("channels.view", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      channel_connection_id: string;
      product_id: string;
      sku: string;
      name: string;
      external_sku: string;
      external_listing_id: string | null;
      buffer_stock: number | null;
      max_listing_qty: number | null;
      inventory_sync_enabled: boolean;
      conn_buffer: number;
      conn_max: number | null;
      listing_id: string | null;
      listing_status: string | null;
      updated_at: DbTimestamp;
    }>(sql`
      select m.id, m.channel_connection_id, m.product_id, p.sku, p.name, m.external_sku, m.external_listing_id,
             m.buffer_stock, m.max_listing_qty, m.inventory_sync_enabled,
             c.buffer_stock as conn_buffer, c.max_listing_qty as conn_max,
             l.id as listing_id, l.status as listing_status, m.updated_at
      from public.sku_mappings m
      join public.products p on p.id = m.product_id and p.tenant_id = m.tenant_id
      join public.channel_connections c on c.id = m.channel_connection_id and c.tenant_id = m.tenant_id
      left join public.channel_listings l on l.sku_mapping_id = m.id and l.tenant_id = m.tenant_id
      where m.channel_connection_id = ${connectionId}::uuid
      order by p.sku
      limit 1000`);
    return rows.map((r) => ({
      id: r.id,
      connectionId: r.channel_connection_id,
      productId: r.product_id,
      productSku: r.sku,
      productName: r.name,
      externalSku: r.external_sku,
      externalListingId: r.external_listing_id,
      bufferStock: r.buffer_stock,
      maxListingQty: r.max_listing_qty,
      inventorySyncEnabled: r.inventory_sync_enabled,
      effectiveBufferStock: r.buffer_stock ?? r.conn_buffer,
      effectiveMaxListingQty: r.max_listing_qty ?? r.conn_max,
      listingId: r.listing_id,
      listingStatus: r.listing_status === null ? null : parseListingStatus(r.listing_status),
      updatedAt: toIso(r.updated_at),
    }));
  });
}

// ---------------------------------------------------------------------------
// Listings (prices are selling prices / MRP only; cost never selected)
// ---------------------------------------------------------------------------
type ListingRow = {
  id: string;
  channel_connection_id: string;
  channel: string;
  region: string;
  sandbox: boolean;
  sku_mapping_id: string;
  product_id: string;
  sku: string;
  name: string;
  external_sku: string;
  external_listing_id: string | null;
  map_buffer_stock: number | null;
  map_max_listing_qty: number | null;
  map_inventory_sync_enabled: boolean;
  status: string;
  title: string | null;
  selling_price: string | null;
  mrp: string | null;
  currency: string | null;
  attributes: unknown;
  validation_errors: unknown;
  on_channel: boolean;
  last_error_code: string | null;
  last_error_message: string | null;
  last_pushed_qty: number | null;
  last_published_at: DbTimestamp | null;
  last_inventory_push_at: DbTimestamp | null;
  status_changed_at: DbTimestamp;
  updated_at: DbTimestamp;
  job_id: string | null;
  job_type: string | null;
  job_status: string | null;
  total: number;
};

function toListingDTO(r: ListingRow, manager: boolean): ListingDTO {
  return {
    id: r.id,
    connectionId: r.channel_connection_id,
    connectorId: connectorFor(r.channel, r.region),
    channel: r.channel,
    region: r.region,
    sandbox: r.sandbox,
    skuMappingId: r.sku_mapping_id,
    productId: r.product_id,
    productSku: r.sku,
    productName: r.name,
    externalSku: r.external_sku,
    externalListingId: r.external_listing_id,
    bufferStock: r.map_buffer_stock,
    maxListingQty: r.map_max_listing_qty,
    inventorySyncEnabled: r.map_inventory_sync_enabled,
    status: parseListingStatus(r.status),
    title: r.title,
    sellingPrice: r.selling_price,
    mrp: r.mrp,
    currency: r.currency,
    attributes: objectOrEmpty(r.attributes),
    validationErrors: issues(r.validation_errors),
    onChannel: r.on_channel,
    lastErrorCode: r.last_error_code,
    lastErrorMessage: r.last_error_message,
    lastPushedQty: r.last_pushed_qty,
    lastPublishedAt: iso(r.last_published_at),
    lastInventoryPushAt: iso(r.last_inventory_push_at),
    statusChangedAt: toIso(r.status_changed_at),
    updatedAt: toIso(r.updated_at),
    pendingJob:
      manager && r.job_id
        ? { id: r.job_id, jobType: r.job_type as SyncJobType, status: r.job_status as SyncJobStatus }
        : null,
  };
}

/** sync_jobs is RLS-restricted to managers; other roles get no pending-job rows at all. */
const LISTING_SELECT = sql`
  select l.id, l.channel_connection_id, c.channel, c.region, c.sandbox, l.sku_mapping_id, l.product_id,
         p.sku, p.name, m.external_sku, l.external_listing_id,
         m.buffer_stock as map_buffer_stock, m.max_listing_qty as map_max_listing_qty,
         m.inventory_sync_enabled as map_inventory_sync_enabled, l.status, l.title,
         l.selling_price::text as selling_price, l.mrp::text as mrp, l.currency, l.attributes,
         l.validation_errors, l.on_channel, l.last_error_code, l.last_error_message, l.last_pushed_qty, l.last_published_at, l.last_inventory_push_at,
         l.status_changed_at, l.updated_at, j.id as job_id, j.job_type, j.status as job_status,
         count(*) over ()::int as total
  from public.channel_listings l
  join public.channel_connections c on c.id = l.channel_connection_id and c.tenant_id = l.tenant_id
  join public.sku_mappings m on m.id = l.sku_mapping_id and m.tenant_id = l.tenant_id
  join public.products p on p.id = l.product_id and p.tenant_id = l.tenant_id
  left join lateral (
    select sj.id, sj.job_type, sj.status from public.sync_jobs sj
    where sj.tenant_id = l.tenant_id and sj.listing_id = l.id and sj.status in ('queued', 'running')
    -- A stock push never hides the listing job that makes the listing read-only.
    order by (sj.job_type = 'inventory_push'), sj.created_at desc limit 1
  ) j on true`;

export async function listChannelListings(input: Partial<ListingFilters> = {}): Promise<ListingListResult> {
  const f = listingFiltersSchema.parse(input);
  return withMarketplaceRead("channels.view", async (tx, ctx) => {
    const like = f.q ? `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const rows = await tx.execute<ListingRow>(sql`
      ${LISTING_SELECT}
      where (${f.connectionId ?? null}::uuid is null or l.channel_connection_id = ${f.connectionId ?? null}::uuid)
        and (${f.status ?? null}::text is null or l.status = ${f.status ?? null}::text
             or (${f.status ?? null}::text = 'action_required' and l.status in ('rejected', 'error')))
        and (${like}::text is null or p.sku ilike ${like} or p.name ilike ${like} or m.external_sku ilike ${like})
      order by l.updated_at desc, l.id
      limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    return {
      rows: rows.map((r) => toListingDTO(r, ctx.manager)),
      total: rows[0]?.total ?? 0,
      page: f.page,
      pageSize: f.pageSize,
    };
  });
}

export async function getChannelListing(id: string): Promise<ListingDTO | null> {
  return withMarketplaceRead("channels.view", async (tx, ctx) => {
    const rows = await tx.execute<ListingRow>(sql`${LISTING_SELECT} where l.id = ${id}::uuid`);
    return rows[0] ? toListingDTO(rows[0], ctx.manager) : null;
  });
}

/** Which channels a product is listed on (product drawer badges; every role). */
export async function listProductChannelListings(productId: string): Promise<ListingDTO[]> {
  return withMarketplaceRead("channels.view", async (tx, ctx) => {
    const rows = await tx.execute<ListingRow>(sql`${LISTING_SELECT} where l.product_id = ${productId}::uuid order by c.channel`);
    return rows.map((r) => toListingDTO(r, ctx.manager));
  });
}

// ---------------------------------------------------------------------------
// Queue + logs (managers only; RLS enforces the same)
// ---------------------------------------------------------------------------
export async function listSyncJobs(input: Partial<SyncJobFilters> = {}): Promise<SyncJobDTO[]> {
  const f = syncJobFiltersSchema.parse(input);
  return withMarketplaceRead("channels.sync_logs", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      channel_connection_id: string;
      listing_id: string | null;
      job_type: string;
      status: string;
      attempts: number;
      max_attempts: number;
      run_after: DbTimestamp;
      last_error_code: string | null;
      last_error: string | null;
      created_at: DbTimestamp;
      completed_at: DbTimestamp | null;
    }>(sql`
      select j.id, j.channel_connection_id, j.listing_id, j.job_type, j.status, j.attempts, j.max_attempts,
             j.run_after, j.last_error_code, j.last_error, j.created_at, j.completed_at
      from public.sync_jobs j
      where j.channel_connection_id is not null and j.shipment_id is null
        and (${f.connectionId ?? null}::uuid is null or j.channel_connection_id = ${f.connectionId ?? null}::uuid)
        and (${f.listingId ?? null}::uuid is null or j.listing_id = ${f.listingId ?? null}::uuid)
        and (${f.status ?? null}::text is null or j.status = ${f.status ?? null}::text)
      order by j.created_at desc
      limit ${f.limit}`);
    return rows.map((r) => ({
      id: r.id,
      connectionId: r.channel_connection_id,
      listingId: r.listing_id,
      jobType: r.job_type as SyncJobType,
      status: r.status as SyncJobStatus,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      runAfter: toIso(r.run_after),
      lastErrorCode: r.last_error_code,
      lastError: r.last_error,
      createdAt: toIso(r.created_at),
      completedAt: iso(r.completed_at),
      retryable: r.status === "failed" || r.status === "dead",
    }));
  });
}

export async function listSyncLogs(input: { connectionId?: string; jobId?: string; limit?: number } = {}): Promise<SyncLogDTO[]> {
  const f = syncLogFiltersSchema.parse(input);
  return withMarketplaceRead("channels.sync_logs", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      channel_connection_id: string | null;
      job_id: string | null;
      listing_id: string | null;
      event: string;
      status: string;
      attempt: number | null;
      duration_ms: number | null;
      http_status: number | null;
      error_code: string | null;
      error_message: string | null;
      payload: unknown;
      created_at: DbTimestamp;
    }>(sql`
      select s.id, s.channel_connection_id, s.job_id, s.listing_id, s.event, s.status, s.attempt, s.duration_ms,
             s.http_status, s.error_code, s.error_message, s.payload, s.created_at
      from public.sync_logs s
      where s.courier_connection_id is null
        and (${f.connectionId ?? null}::uuid is null or s.channel_connection_id = ${f.connectionId ?? null}::uuid)
        and (${f.jobId ?? null}::uuid is null or s.job_id = ${f.jobId ?? null}::uuid)
      order by s.created_at desc
      limit ${f.limit}`);
    return rows.map((r) => ({
      id: r.id,
      connectionId: r.channel_connection_id,
      jobId: r.job_id,
      listingId: r.listing_id,
      event: r.event,
      status: r.status as SyncLogDTO["status"],
      attempt: r.attempt,
      durationMs: r.duration_ms,
      httpStatus: r.http_status,
      errorCode: r.error_code,
      errorMessage: r.error_message,
      payload: objectOrEmpty(r.payload),
      createdAt: toIso(r.created_at),
    }));
  });
}

export async function getSyncHealth(): Promise<SyncHealthDTO> {
  return withMarketplaceRead("channels.sync_logs", async (tx) => {
    const rows = await tx.execute<SyncHealthDTO>(sql`
      select count(*) filter (where status = 'queued')::int as queued,
             count(*) filter (where status = 'running')::int as running,
             count(*) filter (where status = 'failed' and completed_at > now() - interval '7 days')::int as failed,
             count(*) filter (where status = 'dead' and completed_at > now() - interval '7 days')::int as dead
      from public.sync_jobs
      where channel_connection_id is not null and shipment_id is null`);
    return rows[0] ?? { queued: 0, running: 0, failed: 0, dead: 0 };
  });
}

/** Static connector catalog for the connect wizard (no DB, no secrets, no regexes). */
export function getConnectorCatalog(): ConnectorCatalogEntry[] {
  return CONNECTOR_IDS.map((id) => {
    const def = CONNECTORS[id];
    return {
      id,
      family: def.family,
      packs: def.packs,
      regions: def.regions,
      accountRefField: def.accountRefField,
      credentialFields: def.credentialFields.map((f) => ({ key: f.key, secret: f.secret, maxLength: f.maxLength })),
      attributes: def.attributes.map((a) => ({ key: a.key, required: a.required, kind: a.kind, fallback: a.fallback ?? null })),
      liveCallsEnabled: false,
    };
  });
}
