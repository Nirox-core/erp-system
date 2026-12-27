import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Phase 3 Drizzle mirror of supabase/migrations/20251218000016 (SQL is the source of truth:
 * RLS, triggers, CHECKs, and composite tenant FKs live there). Writes go through server actions
 * and ledger RPCs, never `db.insert()` on these tables.
 */
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const stockBucket = pgEnum("stock_bucket", ["available", "reserved", "damaged", "in_transit"]);

export const warehouses = pgTable("warehouses", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  isRetailStore: boolean("is_retail_store").notNull(),
  address: jsonb("address").notNull(),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const products = pgTable("products", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  sku: text("sku").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  brand: text("brand"),
  category: text("category"),
  barcode: text("barcode"),
  barcodeType: text("barcode_type"),
  variantOf: uuid("variant_of"),
  variantAttributes: jsonb("variant_attributes").notNull(),
  isBundle: boolean("is_bundle").notNull(),
  itemKind: text("item_kind").notNull(),
  isSellable: boolean("is_sellable").notNull(),
  isTransportService: boolean("is_transport_service").notNull(),
  serviceTaxMode: text("service_tax_mode").notNull(),
  trackInventory: boolean("track_inventory").notNull(),
  uom: text("uom").notNull(),
  /** What it costs to buy; not column-readable by app_runtime (app.product_costs). */
  purchaseCost: numeric("purchase_cost", { precision: 14, scale: 4 }),
  /** Calculated: purchase cost plus extras. */
  costPrice: numeric("cost_price", { precision: 14, scale: 4 }),
  mrp: numeric("mrp", { precision: 14, scale: 4 }),
  sellingPrice: numeric("selling_price", { precision: 14, scale: 4 }),
  weightKg: numeric("weight_kg", { precision: 12, scale: 4 }),
  lengthCm: numeric("length_cm", { precision: 12, scale: 4 }),
  widthCm: numeric("width_cm", { precision: 12, scale: 4 }),
  heightCm: numeric("height_cm", { precision: 12, scale: 4 }),
  hsnSac: text("hsn_sac"),
  taxCode: text("tax_code"),
  taxProfileId: uuid("tax_profile_id"),
  reorderPoint: integer("reorder_point"),
  trackExpiry: boolean("track_expiry").notNull(),
  expiryWarningDays: integer("expiry_warning_days").notNull(),
  replenishmentMode: text("replenishment_mode").notNull(),
  deletedAt: ts("deleted_at"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const productBundleItems = pgTable("product_bundle_items", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  bundleProductId: uuid("bundle_product_id").notNull(),
  componentProductId: uuid("component_product_id").notNull(),
  quantity: numeric("quantity", { precision: 14, scale: 4 }).notNull(),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const productImages = pgTable("product_images", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  productId: uuid("product_id").notNull(),
  storagePath: text("storage_path").notNull(),
  contentType: text("content_type").notNull(),
  byteSize: integer("byte_size").notNull(),
  sortOrder: smallint("sort_order").notNull(),
  createdBy: uuid("created_by"),
  createdAt: ts("created_at").notNull(),
});

export const warehouseBins = pgTable("warehouse_bins", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  code: text("code").notNull(),
  name: text("name"),
  isActive: boolean("is_active").notNull(),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const warehouseProductSettings = pgTable(
  "warehouse_product_settings",
  {
    tenantId: uuid("tenant_id").notNull(),
    warehouseId: uuid("warehouse_id").notNull(),
    productId: uuid("product_id").notNull(),
    binId: uuid("bin_id"),
    reorderPoint: numeric("reorder_point", { precision: 14, scale: 4 }),
    reorderQty: numeric("reorder_qty", { precision: 14, scale: 4 }),
    updatedBy: uuid("updated_by"),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.warehouseId, t.productId] })]
);

export const stockBalances = pgTable(
  "stock_balances",
  {
    tenantId: uuid("tenant_id").notNull(),
    warehouseId: uuid("warehouse_id").notNull(),
    productId: uuid("product_id").notNull(),
    available: numeric("available", { precision: 14, scale: 4 }).notNull(),
    reserved: numeric("reserved", { precision: 14, scale: 4 }).notNull(),
    damaged: numeric("damaged", { precision: 14, scale: 4 }).notNull(),
    inTransit: numeric("in_transit", { precision: 14, scale: 4 }).notNull(),
    lastLedgerId: uuid("last_ledger_id"),
    lastMovementAt: ts("last_movement_at"),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.warehouseId, t.productId] })]
);

export const stockOperations = pgTable("stock_operations", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  opType: text("op_type").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  request: jsonb("request").notNull(),
  reason: text("reason"),
  notes: text("notes"),
  actorUserId: uuid("actor_user_id"),
  createdAt: ts("created_at").notNull(),
});

export const stockTransfers = pgTable("stock_transfers", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  fromWarehouseId: uuid("from_warehouse_id").notNull(),
  toWarehouseId: uuid("to_warehouse_id").notNull(),
  productId: uuid("product_id").notNull(),
  quantity: numeric("quantity", { precision: 14, scale: 4 }).notNull(),
  receivedQuantity: numeric("received_quantity", { precision: 14, scale: 4 }),
  damagedQuantity: numeric("damaged_quantity", { precision: 14, scale: 4 }),
  status: text("status").notNull(),
  notes: text("notes"),
  dispatchOperationId: uuid("dispatch_operation_id").notNull(),
  receiveOperationId: uuid("receive_operation_id"),
  cancelOperationId: uuid("cancel_operation_id"),
  createdBy: uuid("created_by"),
  receivedBy: uuid("received_by"),
  cancelledBy: uuid("cancelled_by"),
  createdAt: ts("created_at").notNull(),
  receivedAt: ts("received_at"),
  cancelledAt: ts("cancelled_at"),
  updatedAt: ts("updated_at").notNull(),
});

export const stockLedger = pgTable("stock_ledger", {
  id: uuid("id").primaryKey(),
  seq: bigint("seq", { mode: "bigint" }).notNull(),
  tenantId: uuid("tenant_id").notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  productId: uuid("product_id").notNull(),
  bucket: stockBucket("bucket").notNull(),
  quantityDelta: numeric("quantity_delta", { precision: 14, scale: 4 }).notNull(),
  balanceAfter: numeric("balance_after", { precision: 14, scale: 4 }).notNull(),
  movementType: text("movement_type").notNull(),
  reason: text("reason"),
  notes: text("notes"),
  referenceType: text("reference_type"),
  referenceId: text("reference_id"),
  channel: text("channel"),
  idempotencyKey: text("idempotency_key").notNull(),
  actorUserId: uuid("actor_user_id"),
  movementGroupId: uuid("movement_group_id"),
  transferId: uuid("transfer_id"),
  batchId: uuid("batch_id"),
  createdAt: ts("created_at").notNull(),
});

/** Migration 036. Amounts always add up to stock_balances; both are written by the ledger trigger only. */
export const stockBatches = pgTable("stock_batches", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  productId: uuid("product_id").notNull(),
  batchNumber: text("batch_number").notNull(),
  mfgDate: date("mfg_date"),
  expiryDate: date("expiry_date").notNull(),
  availableQty: numeric("available_qty", { precision: 14, scale: 4 }).notNull(),
  reservedQty: numeric("reserved_qty", { precision: 14, scale: 4 }).notNull(),
  damagedQty: numeric("damaged_qty", { precision: 14, scale: 4 }).notNull(),
  inTransitQty: numeric("in_transit_qty", { precision: 14, scale: 4 }).notNull(),
  expiringNotifiedAt: ts("expiring_notified_at"),
  expiredNotifiedAt: ts("expired_notified_at"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

/** Which batches an order or quotation holds, shipped and got back. */
export const stockBatchAllocations = pgTable(
  "stock_batch_allocations",
  {
    tenantId: uuid("tenant_id").notNull(),
    referenceType: text("reference_type").$type<"order" | "quotation">().notNull(),
    referenceId: uuid("reference_id").notNull(),
    warehouseId: uuid("warehouse_id").notNull(),
    productId: uuid("product_id").notNull(),
    batchId: uuid("batch_id").notNull(),
    reservedQty: numeric("reserved_qty", { precision: 14, scale: 4 }).notNull(),
    fulfilledQty: numeric("fulfilled_qty", { precision: 14, scale: 4 }).notNull(),
    returnedQty: numeric("returned_qty", { precision: 14, scale: 4 }).notNull(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.referenceType, t.referenceId, t.batchId] })]
);

export const stockCountSessions = pgTable("stock_count_sessions", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  binId: uuid("bin_id"),
  countNumber: text("count_number").notNull(),
  status: text("status").$type<"draft" | "in_progress" | "pending_approval" | "posted" | "cancelled">().notNull(),
  notes: text("notes"),
  createdBy: uuid("created_by"),
  submittedBy: uuid("submitted_by"),
  submittedAt: ts("submitted_at"),
  approvedBy: uuid("approved_by"),
  postedAt: ts("posted_at"),
  stockOperationId: uuid("stock_operation_id"),
  cancelledBy: uuid("cancelled_by"),
  cancelledAt: ts("cancelled_at"),
  cancelReason: text("cancel_reason"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const stockCountLines = pgTable("stock_count_lines", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  sessionId: uuid("session_id").notNull(),
  productId: uuid("product_id").notNull(),
  batchId: uuid("batch_id"),
  expectedQty: numeric("expected_qty", { precision: 14, scale: 4 }).notNull(),
  countedQty: numeric("counted_qty", { precision: 14, scale: 4 }),
  /** Generated: counted_qty - expected_qty. */
  varianceQty: numeric("variance_qty", { precision: 14, scale: 4 }).generatedAlwaysAs(sql`counted_qty - expected_qty`),
  reason: text("reason"),
  countedBy: uuid("counted_by"),
  countedAt: ts("counted_at"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const stockAlerts = pgTable("stock_alerts", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  productId: uuid("product_id").notNull(),
  alertType: text("alert_type").notNull(),
  status: text("status").notNull(),
  threshold: numeric("threshold", { precision: 14, scale: 4 }).notNull(),
  availableAtOpen: numeric("available_at_open", { precision: 14, scale: 4 }).notNull(),
  availableNow: numeric("available_now", { precision: 14, scale: 4 }).notNull(),
  openedAt: ts("opened_at").notNull(),
  resolvedAt: ts("resolved_at"),
});
