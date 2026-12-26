import { boolean, integer, jsonb, numeric, pgTable, smallint, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Phase 4 Drizzle mirror of supabase/migrations/20251219000017 (SQL is the source of truth:
 * RLS, guards, CHECKs, grants). `credentials_ciphertext` is intentionally absent: app_runtime
 * cannot SELECT it, and the worker reads it only via app.sync_job_credentials().
 * Writes go through server actions / RPCs, never `db.insert()` on these tables.
 */
export const channelConnections = pgTable("channel_connections", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  channel: text("channel").notNull(),
  region: text("region").notNull(),
  sandbox: boolean("sandbox").notNull(),
  status: text("status").notNull(),
  displayName: text("display_name"),
  externalAccountRef: text("external_account_ref"),
  credentialsKeyVersion: smallint("credentials_key_version"),
  credentialsPreview: jsonb("credentials_preview").notNull(),
  credentialsUpdatedAt: timestamp("credentials_updated_at", { withTimezone: true }),
  bufferStock: integer("buffer_stock").notNull(),
  maxListingQty: integer("max_listing_qty"),
  inventorySyncEnabled: boolean("inventory_sync_enabled").notNull(),
  stockWarehouseIds: uuid("stock_warehouse_ids").array().notNull(),
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  lastErrorCode: text("last_error_code"),
  lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const skuMappings = pgTable("sku_mappings", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  productId: uuid("product_id").notNull(),
  channelConnectionId: uuid("channel_connection_id").notNull(),
  externalSku: text("external_sku").notNull(),
  externalListingId: text("external_listing_id"),
  bufferStock: integer("buffer_stock"),
  maxListingQty: integer("max_listing_qty"),
  inventorySyncEnabled: boolean("inventory_sync_enabled").notNull(),
  createdBy: uuid("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const channelListings = pgTable("channel_listings", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  channelConnectionId: uuid("channel_connection_id").notNull(),
  skuMappingId: uuid("sku_mapping_id").notNull(),
  productId: uuid("product_id").notNull(),
  status: text("status").notNull(),
  title: text("title"),
  sellingPrice: numeric("selling_price", { precision: 14, scale: 4 }),
  mrp: numeric("mrp", { precision: 14, scale: 4 }),
  currency: text("currency"),
  attributes: jsonb("attributes").notNull(),
  externalListingId: text("external_listing_id"),
  validationErrors: jsonb("validation_errors").notNull(),
  /** Migration 039. Always null while the listing is live. */
  onChannel: boolean("on_channel").notNull().default(false),
  lastErrorCode: text("last_error_code"),
  lastErrorMessage: text("last_error_message"),
  lastPushedQty: integer("last_pushed_qty"),
  lastPublishedAt: timestamp("last_published_at", { withTimezone: true }),
  lastInventoryPushAt: timestamp("last_inventory_push_at", { withTimezone: true }),
  statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull(),
  createdBy: uuid("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

/** Migration 029. Websites without a connection; archived = !isActive with deletedAt set. */
export const manualStores = pgTable("manual_stores", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  url: text("url"),
  isActive: boolean("is_active").notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

/** Migration 029. A SKU ticked by hand on one store: exactly one of manualStoreId / channelConnectionId is set. */
export const storeListings = pgTable("store_listings", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  productId: uuid("product_id").notNull(),
  manualStoreId: uuid("manual_store_id"),
  channelConnectionId: uuid("channel_connection_id"),
  isListed: boolean("is_listed").notNull(),
  itemUrl: text("item_url"),
  websiteQty: integer("website_qty"),
  lastCheckedBy: uuid("last_checked_by"),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  createdBy: uuid("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const syncJobs = pgTable("sync_jobs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  /** Exactly one of channel / courier connection is set (sync_jobs_target_check). */
  channelConnectionId: uuid("channel_connection_id"),
  courierConnectionId: uuid("courier_connection_id"),
  shipmentId: uuid("shipment_id"),
  listingId: uuid("listing_id"),
  jobType: text("job_type").notNull(),
  status: text("status").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  request: jsonb("request").notNull(),
  attempts: integer("attempts").notNull(),
  maxAttempts: integer("max_attempts").notNull(),
  runAfter: timestamp("run_after", { withTimezone: true }).notNull(),
  leaseToken: uuid("lease_token"),
  leasedUntil: timestamp("leased_until", { withTimezone: true }),
  lastErrorCode: text("last_error_code"),
  lastError: text("last_error"),
  result: jsonb("result").notNull(),
  createdBy: uuid("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

export const syncLogs = pgTable("sync_logs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  channelConnectionId: uuid("channel_connection_id"),
  courierConnectionId: uuid("courier_connection_id"),
  shipmentId: uuid("shipment_id"),
  jobId: uuid("job_id"),
  listingId: uuid("listing_id"),
  direction: text("direction").notNull(),
  status: text("status").notNull(),
  event: text("event").notNull(),
  attempt: integer("attempt"),
  durationMs: integer("duration_ms"),
  httpStatus: integer("http_status"),
  errorCode: text("error_code"),
  errorMessage: text("error_message"),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});
