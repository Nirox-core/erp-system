import { date, bigint, boolean, char, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Phase 6 Drizzle mirror of supabase/migrations/20251222000020 (SQL is the source of truth: RLS,
 * guards, CHECKs, grants). Intentionally absent because app_runtime cannot SELECT them:
 * courier_connections.credentials_ciphertext / webhook_secret_ciphertext / credentials_preview
 * (preview: app.courier_credential_previews(), managers only), tracking_events.raw_payload,
 * ndr_cases.action_payload. Writes go through server actions / RPCs, never `db.insert()`.
 */
const ts = (name: string) => timestamp(name, { withTimezone: true });
const weight = (name: string) => numeric(name, { precision: 12, scale: 4 });
const money = (name: string) => numeric(name, { precision: 14, scale: 4 });

export const courierConnections = pgTable("courier_connections", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  provider: text("provider").notNull(),
  profile: text("profile").notNull(),
  region: text("region").notNull(),
  sandbox: boolean("sandbox").notNull(),
  status: text("status").notNull(),
  displayName: text("display_name"),
  externalAccountRef: text("external_account_ref"),
  volumetricDivisor: numeric("volumetric_divisor", { precision: 10, scale: 2 }).notNull(),
  volumetricUnit: text("volumetric_unit").notNull(),
  pickupWarehouseId: uuid("pickup_warehouse_id"),
  lastErrorCode: text("last_error_code"),
  lastErrorAt: ts("last_error_at"),
  lastUsedAt: ts("last_used_at"),
  createdBy: uuid("created_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const shippingRules = pgTable("shipping_rules", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  priority: integer("priority").notNull(),
  conditions: jsonb("conditions").notNull(),
  courierConnectionId: uuid("courier_connection_id").notNull(),
  serviceCode: text("service_code"),
  isActive: boolean("is_active").notNull(),
  createdBy: uuid("created_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const shipments = pgTable("shipments", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  orderId: uuid("order_id"),
  awb: text("awb"),
  carrier: text("carrier"),
  status: text("status").notNull(),
  route: text("route").notNull(),
  sandbox: boolean("sandbox").notNull(),
  provider: text("provider").notNull(),
  profile: text("profile"),
  courierConnectionId: uuid("courier_connection_id"),
  channelConnectionId: uuid("channel_connection_id"),
  warehouseId: uuid("warehouse_id"),
  serviceCode: text("service_code"),
  serviceName: text("service_name"),
  courierReference: text("courier_reference"),
  labelFormat: text("label_format").notNull(),
  labelStoragePath: text("label_storage_path"),
  paymentMode: text("payment_mode").notNull(),
  codAmount: money("cod_amount").notNull(),
  currency: char("currency", { length: 3 }),
  boxCount: integer("box_count").notNull(),
  deadWeightKg: weight("dead_weight_kg"),
  volumetricWeightKg: weight("volumetric_weight_kg"),
  billableWeightKg: weight("billable_weight_kg"),
  volumetricDivisor: numeric("volumetric_divisor", { precision: 10, scale: 2 }),
  volumetricUnit: text("volumetric_unit"),
  destCity: text("dest_city"),
  destRegion: text("dest_region"),
  destPostalCode: text("dest_postal_code"),
  destCountry: text("dest_country"),
  estimatedDeliveryAt: ts("estimated_delivery_at"),
  statusEventAt: ts("status_event_at"),
  transporterName: text("transporter_name"),
  vehicleNumber: text("vehicle_number"),
  lrNumber: text("lr_number"),
  ewayBillNumber: text("eway_bill_number"),
  ewayBillValidUntil: ts("eway_bill_valid_until"),
  manifestId: uuid("manifest_id"),
  pickupAt: ts("pickup_at"),
  pickupReference: text("pickup_reference"),
  bookedAt: ts("booked_at"),
  pickedUpAt: ts("picked_up_at"),
  deliveredAt: ts("delivered_at"),
  cancelRequestedAt: ts("cancel_requested_at"),
  cancelledAt: ts("cancelled_at"),
  cancelReason: text("cancel_reason"),
  rtoReceivedAt: ts("rto_received_at"),
  lastPolledAt: ts("last_polled_at"),
  lastErrorCode: text("last_error_code"),
  publicTrackingRevokedAt: ts("public_tracking_revoked_at"),
  createdBy: uuid("created_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const shipmentBoxes = pgTable("shipment_boxes", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  shipmentId: uuid("shipment_id").notNull(),
  boxNumber: integer("box_number").notNull(),
  weightKg: weight("weight_kg"),
  lengthCm: weight("length_cm"),
  widthCm: weight("width_cm"),
  heightCm: weight("height_cm"),
  volumetricWeightKg: weight("volumetric_weight_kg"),
  billableWeightKg: weight("billable_weight_kg"),
  childAwb: text("child_awb"),
  contents: jsonb("contents").notNull(),
  createdAt: ts("created_at").notNull(),
});

export const trackingEvents = pgTable("tracking_events", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  shipmentId: uuid("shipment_id").notNull(),
  seq: bigint("seq", { mode: "bigint" }).notNull(),
  eventCode: text("event_code").notNull(),
  status: text("status"),
  eventAt: ts("event_at").notNull(),
  location: text("location"),
  description: text("description"),
  source: text("source").notNull(),
  createdAt: ts("created_at").notNull(),
});

export const ndrCases = pgTable("ndr_cases", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  shipmentId: uuid("shipment_id").notNull(),
  status: text("status").notNull(),
  reasonCode: text("reason_code"),
  reason: text("reason"),
  resolution: text("resolution"),
  attemptCount: integer("attempt_count").notNull(),
  lastAttemptAt: ts("last_attempt_at"),
  actionDeadlineAt: ts("action_deadline_at"),
  action: text("action"),
  actionRequestedAt: ts("action_requested_at"),
  actionRequestedBy: uuid("action_requested_by"),
  lastErrorCode: text("last_error_code"),
  resolvedAt: ts("resolved_at"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const pickupManifests = pgTable("pickup_manifests", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  manifestNumber: text("manifest_number").notNull(),
  courierConnectionId: uuid("courier_connection_id"),
  provider: text("provider").notNull(),
  carrier: text("carrier"),
  warehouseId: uuid("warehouse_id"),
  status: text("status").notNull(),
  storagePath: text("storage_path"),
  handedOverAt: ts("handed_over_at"),
  createdBy: uuid("created_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

/** Freight cost: RLS returns rows to tenant_admin / operations_manager only. */
export const freightReconciliation = pgTable("freight_reconciliation", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  shipmentId: uuid("shipment_id").notNull(),
  expectedAmount: money("expected_amount"),
  billedAmount: money("billed_amount"),
  variance: money("variance"),
  currency: char("currency", { length: 3 }),
  quotedWeightKg: weight("quoted_weight_kg"),
  billedWeightKg: weight("billed_weight_kg"),
  codExpectedAmount: money("cod_expected_amount").notNull(),
  codRemittedAmount: money("cod_remitted_amount"),
  status: text("status").notNull(),
  /** Generated: billed - quoted weight. */
  weightVarianceKg: weight("weight_variance_kg"),
  billReference: text("bill_reference"),
  billSource: text("bill_source"),
  billedAt: ts("billed_at"),
  codRemittanceStatus: text("cod_remittance_status").notNull(),
  codRemittedAt: date("cod_remitted_at"),
  disputeReason: text("dispute_reason"),
  disputedAt: ts("disputed_at"),
  resolvedAt: ts("resolved_at"),
  resolution: text("resolution"),
  resolutionNote: text("resolution_note"),
  creditAmount: money("credit_amount"),
  reviewedBy: uuid("reviewed_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const rtoReceipts = pgTable("rto_receipts", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  shipmentId: uuid("shipment_id").notNull(),
  orderId: uuid("order_id").notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  stockOperationId: uuid("stock_operation_id"),
  creditNoteId: uuid("credit_note_id"),
  completed: boolean("completed").notNull(),
  shortQuantity: money("short_quantity").notNull(),
  reason: text("reason"),
  receivedBy: uuid("received_by"),
  createdAt: ts("created_at").notNull(),
});

export const rtoReceiptItems = pgTable("rto_receipt_items", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  receiptId: uuid("receipt_id").notNull(),
  orderItemId: uuid("order_item_id").notNull(),
  availableQty: money("available_qty").notNull(),
  damagedQty: money("damaged_qty").notNull(),
});

/** Combined pick lists and packing scans: mirror of supabase/migrations/20260106000037. Written only by RPCs. */
export const pickLists = pgTable("pick_lists", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  pickListNumber: text("pick_list_number").notNull(),
  warehouseId: uuid("warehouse_id").notNull(),
  status: text("status").$type<"open" | "completed" | "cancelled">().notNull(),
  createdBy: uuid("created_by"),
  completedAt: ts("completed_at"),
  cancelledAt: ts("cancelled_at"),
  closedBy: uuid("closed_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const pickListOrders = pgTable(
  "pick_list_orders",
  {
    tenantId: uuid("tenant_id").notNull(),
    pickListId: uuid("pick_list_id").notNull(),
    orderId: uuid("order_id").notNull(),
    createdAt: ts("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.pickListId, t.orderId] })]
);

export const orderLabels = pgTable("order_labels", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  orderId: uuid("order_id").notNull(),
  originalPath: text("original_path").notNull(),
  croppedPath: text("cropped_path").notNull(),
  preset: text("preset").notNull(),
  cropBox: jsonb("crop_box").notNull(),
  pageCount: integer("page_count").notNull(),
  fileSizeBytes: integer("file_size_bytes").notNull(),
  source: text("source").notNull(),
  uploadedBy: uuid("uploaded_by"),
  uploadedAt: ts("uploaded_at").notNull(),
  printedAt: ts("printed_at"),
  printedBy: uuid("printed_by"),
  printCount: integer("print_count").notNull(),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const storeLabelCropPrefs = pgTable("store_label_crop_prefs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  storeKey: text("store_key").notNull(),
  preset: text("preset").notNull(),
  cropBox: jsonb("crop_box").notNull(),
  updatedBy: uuid("updated_by"),
  createdAt: ts("created_at").notNull(),
  updatedAt: ts("updated_at").notNull(),
});

export const orderPackVerifications = pgTable("order_pack_verifications", {
  id: uuid("id").primaryKey(),
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  tenantId: uuid("tenant_id").notNull(),
  orderId: uuid("order_id").notNull(),
  fingerprint: text("fingerprint").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  manualItems: integer("manual_items").notNull(),
  packedBy: uuid("packed_by"),
  packedAt: ts("packed_at").notNull(),
  createdAt: ts("created_at").notNull(),
});
