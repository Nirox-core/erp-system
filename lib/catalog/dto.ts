/**
 * Phase 3 read DTOs. Money and quantities are NUMERIC text (never JS floats). Cost price and
 * margin exist only on `ProductStaffDTO` (tenant_admin / operations_manager): for every other
 * role the SQL selects NULL for those columns and the mapper omits the keys entirely, so the
 * values never reach React props, JSON, or CSV.
 */
import type { AuditActor } from "../audit/actor.ts";
import type { DbTimestamp } from "../db/timestamps.ts";
import { toIso } from "../db/timestamps.ts";
import type { BarcodeType } from "./barcode";
import type { ExtraCostLine } from "./cost-math.ts";
import type { ItemKind, LedgerMovementType, ReplenishmentMode, ServiceTaxMode } from "./schemas.ts";
import type { DimensionUnit, WeightUnit } from "./units";

export type StockTotals = {
  /** Units that can be sold: expired batches are left out and reported in `expired`. */
  available: string;
  expired: string;
  reserved: string;
  damaged: string;
  inTransit: string;
};

type ProductCommon = {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  barcode: string | null;
  barcodeType: BarcodeType | null;
  uom: string;
  mrp: string | null;
  sellingPrice: string | null;
  /** Canonical units; convert for display with lib/catalog/units (fromKg / fromCm). */
  weightKg: string | null;
  lengthCm: string | null;
  widthCm: string | null;
  heightCm: string | null;
  hsnSac: string | null;
  taxCode: string | null;
  taxProfileId: string | null;
  reorderPoint: number;
  variantOf: string | null;
  variantAttributes: Record<string, string>;
  /** true = a Product (put together from items); false = an item, typed by itemKind. */
  isBundle: boolean;
  itemKind: ItemKind;
  /** false for associated items: never on orders, quotes, POS, price lists or marketplaces. */
  isSellable: boolean;
  isTransportService: boolean;
  serviceTaxMode: ServiceTaxMode;
  trackInventory: boolean;
  /** Stock is kept in batches with an expiry date. Fixed while any stock is on hand. */
  trackExpiry: boolean;
  expiryWarningDays: number;
  replenishmentMode: ReplenishmentMode;
  /** Totals across warehouses (bundles: derived buildable quantity in `available`). */
  stock: StockTotals;
  /** Open low-stock / out-of-stock alerts across warehouses. */
  openAlerts: number;
  createdAt: string;
  updatedAt: string;
};

export type ProductStaffDTO = ProductCommon & {
  costVisible: true;
  /** Items only: what it costs to buy. The editable figure. */
  purchaseCost: string | null;
  extraCosts: ExtraCostLine[];
  /** All extra lines together; null when the base cost is unknown. */
  extraCost: string | null;
  /** Calculated full cost: purchase cost (Products: componentCost) + extraCost. Never typed in. */
  costPrice: string | null;
  /** Products only: sum(full cost of each component x qty); null when a component has no cost. */
  componentCost: string | null;
  /** Same as costPrice; kept for the current product drawer. */
  effectiveCost: string | null;
  /** (selling - costPrice) / selling * 100, 2 dp; null when either price is missing. */
  marginPct: string | null;
};

export type ProductRestrictedDTO = ProductCommon & { costVisible: false };

export type ProductDTO = ProductStaffDTO | ProductRestrictedDTO;

/** Lines that prefill a new item or Product. updatedAt goes back with the save; null = none saved yet. */
export type DefaultExtraCostsDTO = { lines: ExtraCostLine[]; updatedAt: string | null };

export type CatalogMeta = {
  /** Tenant base currency (ISO 4217) for all prices; never assumed. */
  currency: string | null;
  weightUnit: WeightUnit;
  dimensionUnit: DimensionUnit;
  costVisible: boolean;
  /** Workspace time zone for dates (IANA name). */
  timeZone: string;
};

export type ProductListResult = {
  rows: ProductDTO[];
  total: number;
  page: number;
  pageSize: number;
  meta: CatalogMeta;
};

export type ProductImageDTO = {
  id: string;
  /** Short-lived signed URL (10 min) or null if signing failed. */
  url: string | null;
  contentType: string;
  byteSize: number;
  sortOrder: number;
};

export type BundleComponentDTO = {
  componentProductId: string;
  sku: string;
  name: string;
  /** goods (sold inside the Product) or associated (box, tape). */
  itemKind: ItemKind;
  trackInventory: boolean;
  quantity: string;
  available: string;
  /** Full cost of one unit, null when it has no cost. The key exists only for roles with catalog.view_cost. */
  costPrice?: string | null;
};

/** Virtual (buildable) bundle quantity at one location: floor(min(component available / qty)). */
export type BundleAvailabilityDTO = {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  available: string;
};

export type VariantSummaryDTO = {
  id: string;
  sku: string;
  name: string;
  variantAttributes: Record<string, string>;
  available: string;
};

export type StockLevelDTO = {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  isRetailStore: boolean;
  productId: string;
  sku: string;
  name: string;
  trackExpiry: boolean;
  /** Sellable units; `expired` units are on the shelf as well and wait for a write-off. */
  available: string;
  expired: string;
  reserved: string;
  damaged: string;
  inTransit: string;
  /** Effective threshold: per-warehouse override, else the product default. */
  reorderPoint: string;
  reorderPointOverride: string | null;
  reorderQty: string | null;
  binId: string | null;
  binCode: string | null;
  lowStock: boolean;
  alertType: "low_stock" | "out_of_stock" | null;
  lastMovementAt: string | null;
};

export type ProductDetailDTO = {
  product: ProductDTO;
  meta: CatalogMeta;
  stockByWarehouse: StockLevelDTO[];
  /** Bundles only (empty otherwise): virtual availability per location; no stock_balances rows exist. */
  bundleAvailability: BundleAvailabilityDTO[];
  variants: VariantSummaryDTO[];
  bundleItems: BundleComponentDTO[];
  images: ProductImageDTO[];
};

export type StockLevelListResult = {
  rows: StockLevelDTO[];
  total: number;
  page: number;
  pageSize: number;
};

/** One ledger line in the product drawer: no ids of people, no emails for warehouse staff, no costs. */
export type ProductMovementDTO = {
  seq: string;
  createdAt: string;
  actor: Pick<AuditActor, "kind" | "name">;
  warehouseCode: string;
  bucket: LedgerEntryDTO["bucket"];
  quantityDelta: string;
  balanceAfter: string;
  movementType: LedgerMovementType;
  reason: string | null;
};
export type ProductMovementsPage = { rows: ProductMovementDTO[]; hasMore: boolean };

export type LedgerEntryDTO = {
  id: string;
  /** Monotonic insertion order (string: bigint). Use as the keyset cursor. */
  seq: string;
  createdAt: string;
  warehouseId: string;
  warehouseCode: string;
  productId: string;
  sku: string;
  productDeleted: boolean;
  bucket: "available" | "reserved" | "damaged" | "in_transit";
  quantityDelta: string;
  balanceAfter: string;
  movementType: LedgerMovementType;
  reason: string | null;
  notes: string | null;
  referenceType: string | null;
  referenceId: string | null;
  channel: string | null;
  actorUserId: string | null;
  actorName: string | null;
  operationId: string | null;
  transferId: string | null;
  /** The product tracks expiry dates today, so a compensating entry must name a batch. */
  trackExpiry: boolean;
  batch: { id: string; batchNumber: string; expiryDate: string } | null;
};

export type TransferDTO = {
  id: string;
  status: "in_transit" | "received" | "cancelled";
  fromWarehouseId: string;
  fromWarehouseCode: string;
  toWarehouseId: string;
  toWarehouseCode: string;
  productId: string;
  sku: string;
  productDeleted: boolean;
  name: string;
  quantity: string;
  receivedQuantity: string | null;
  damagedQuantity: string | null;
  notes: string | null;
  createdAt: string;
  receivedAt: string | null;
  cancelledAt: string | null;
  /** What was sent per batch, first expiry first (empty without expiry tracking). */
  batches: { id: string; batchNumber: string; expiryDate: string; quantity: string }[];
};

export type StockAlertDTO = {
  id: string;
  warehouseId: string;
  warehouseCode: string;
  productId: string;
  sku: string;
  name: string;
  alertType: "low_stock" | "out_of_stock";
  status: "open" | "resolved";
  threshold: string;
  availableAtOpen: string;
  availableNow: string;
  openedAt: string;
  resolvedAt: string | null;
};

export type WarehouseDTO = {
  id: string;
  code: string;
  name: string;
  isRetailStore: boolean;
  address: Record<string, string | null>;
  binCount: number;
  createdAt: string;
};

export type BinDTO = {
  id: string;
  warehouseId: string;
  code: string;
  name: string | null;
  isActive: boolean;
};

/** Returned by every stock mutation action. `replayed` = idempotent retry, nothing new written. */
export type StockMutationResult = {
  operationId: string;
  transferId: string | null;
  replayed: boolean;
};

// ---------------------------------------------------------------------------
// Row -> DTO mappers (explicit field lists; never spread raw rows)
// ---------------------------------------------------------------------------
export type ProductRow = {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  barcode: string | null;
  barcode_type: string | null;
  uom: string;
  cost_price: string | null;
  purchase_cost: string | null;
  component_cost: string | null;
  extra_cost: string | null;
  extra_costs: ExtraCostLine[] | null;
  margin_pct: string | null;
  mrp: string | null;
  selling_price: string | null;
  weight_kg: string | null;
  length_cm: string | null;
  width_cm: string | null;
  height_cm: string | null;
  hsn_sac: string | null;
  tax_code: string | null;
  tax_profile_id: string | null;
  reorder_point: number | null;
  variant_of: string | null;
  variant_attributes: Record<string, unknown> | null;
  is_bundle: boolean;
  item_kind: ItemKind;
  is_sellable: boolean;
  is_transport_service: boolean;
  service_tax_mode: ServiceTaxMode;
  track_inventory: boolean;
  track_expiry: boolean;
  expiry_warning_days: number;
  replenishment_mode: string;
  expired: string;
  available: string;
  reserved: string;
  damaged: string;
  in_transit: string;
  open_alerts: number;
  created_at: DbTimestamp;
  updated_at: DbTimestamp;
};

export function stringRecord(value: Record<string, unknown> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!value) return out;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

export function nullableRecord(value: Record<string, unknown> | null | undefined): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!value) return out;
  for (const [key, entry] of Object.entries(value)) {
    out[key] = typeof entry === "string" ? entry : null;
  }
  return out;
}

export function toProductDTO(row: ProductRow, costVisible: boolean): ProductDTO {
  const common: ProductCommon = {
    id: row.id,
    sku: row.sku,
    name: row.name,
    description: row.description,
    brand: row.brand,
    category: row.category,
    barcode: row.barcode,
    barcodeType: row.barcode_type as BarcodeType | null,
    uom: row.uom,
    mrp: row.mrp,
    sellingPrice: row.selling_price,
    weightKg: row.weight_kg,
    lengthCm: row.length_cm,
    widthCm: row.width_cm,
    heightCm: row.height_cm,
    hsnSac: row.hsn_sac,
    taxCode: row.tax_code,
    taxProfileId: row.tax_profile_id,
    reorderPoint: row.reorder_point ?? 0,
    variantOf: row.variant_of,
    variantAttributes: stringRecord(row.variant_attributes),
    isBundle: row.is_bundle,
    itemKind: row.item_kind,
    isSellable: row.is_sellable,
    isTransportService: row.is_transport_service,
    serviceTaxMode: row.service_tax_mode,
    trackInventory: row.track_inventory,
    trackExpiry: row.track_expiry,
    expiryWarningDays: Number(row.expiry_warning_days),
    replenishmentMode: row.replenishment_mode === "buy_when_ordered" ? "buy_when_ordered" : "keep_in_stock",
    stock: {
      available: row.available,
      expired: row.expired,
      reserved: row.reserved,
      damaged: row.damaged,
      inTransit: row.in_transit,
    },
    openAlerts: Number(row.open_alerts),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
  if (!costVisible) return { ...common, costVisible: false };
  return {
    ...common,
    costVisible: true,
    purchaseCost: row.purchase_cost,
    extraCosts: (row.extra_costs ?? []).map((l) => ({ label: l.label, basis: l.basis, value: l.value, sortOrder: l.sortOrder })),
    extraCost: row.extra_cost,
    costPrice: row.cost_price,
    componentCost: row.component_cost,
    effectiveCost: row.cost_price,
    marginPct: row.margin_pct,
  };
}
