/**
 * Zod schemas for Phase 3 catalog / inventory forms and server actions. Client-safe: the same
 * schema validates the form in the browser and the payload again on the server.
 * Money / quantities are decimal strings (NUMERIC(14,4)); numbers are accepted only if their
 * string form is a plain decimal, so float artefacts like 0.30000000000000004 are rejected.
 */
import { z } from "zod";

import { BARCODE_TYPES, isValidGtin } from "./barcode.ts";
import { BUNDLE_MAX_COMPONENT_QTY, BUNDLE_MAX_COMPONENTS } from "./bundle-limits.ts";
import { CATEGORY_MAX_LENGTH, normalizeCategory } from "./category.ts";
import { EXTRA_COST_BASES, EXTRA_COST_MAX_LINES, EXTRA_COST_MAX_PERCENT } from "./cost-math.ts";
import { STORE_REF_PATTERN } from "../marketplace/store-ref.ts";
import { DIMENSION_UNITS, WEIGHT_UNITS } from "./units.ts";

const decimal = (pattern: RegExp) =>
  z
    .union([z.string(), z.number()])
    .transform((value) => (typeof value === "number" ? String(value) : value.trim()))
    .pipe(z.string().regex(pattern, "invalid_decimal"));

/** NUMERIC(14,4), non-negative. */
export const moneySchema = decimal(/^\d{1,10}(\.\d{1,4})?$/);
/** Weight / dimension input in the user's unit; small enough to stay inside NUMERIC(12,4) as kg/cm. */
export const measurementSchema = decimal(/^\d{1,6}(\.\d{1,4})?$/);
/** Positive quantity. */
export const quantitySchema = decimal(/^\d{1,10}(\.\d{1,4})?$/).refine((v) => !/^0+(\.0+)?$/.test(v), "zero");
/** Signed, non-zero quantity delta (manual adjustments). */
export const quantityDeltaSchema = decimal(/^-?\d{1,10}(\.\d{1,4})?$/).refine(
  (v) => !/^-?0+(\.0+)?$/.test(v),
  "zero"
);
/** Non-negative quantity (reorder points, damaged-on-arrival). */
export const nonNegativeQuantitySchema = decimal(/^\d{1,10}(\.\d{1,4})?$/);

export const REPLENISHMENT_MODES = ["keep_in_stock", "buy_when_ordered"] as const;
export type ReplenishmentMode = (typeof REPLENISHMENT_MODES)[number];

/** Items: sold (goods), used up in packing (associated) or work done (service). A Product (is_bundle) is always `goods`. */
export const ITEM_KINDS = ["goods", "associated", "service"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
/** same_as_goods: taxed like the goods on the same document (transport). */
export const SERVICE_TAX_MODES = ["standard", "same_as_goods"] as const;
export type ServiceTaxMode = (typeof SERVICE_TAX_MODES)[number];

/** Client-generated per-submission key: a double-click or retry replays instead of duplicating. */
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$/);

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

const emptyToNull = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === "" || v === undefined ? null : v), schema.nullable()).prefault(null);

export const skuSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/, "invalid_sku");

const variantAttributesSchema = z
  .record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(80))
  .refine((attrs) => Object.keys(attrs).length <= 10, "too_many_attributes")
  .default({});

/** Whole component quantity 1..9999 per bundle ("2" or "2.0000"); same rule as the DB CHECK. */
const bundleQuantitySchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .pipe(z.string().regex(/^\d{1,4}(\.0{1,4})?$/, "bundle_quantity"))
  .transform((v) => String(Number(v)))
  .refine((v) => Number(v) >= 1 && Number(v) <= BUNDLE_MAX_COMPONENT_QTY, "bundle_quantity");

const bundleItemSchema = z.object({
  componentProductId: z.guid(),
  quantity: bundleQuantitySchema,
});

const extraCostLineSchema = z
  .object({
    label: z.string().trim().min(1, "required").max(80),
    basis: z.enum(EXTRA_COST_BASES),
    value: moneySchema,
    /** Left out = the order of the list. */
    sortOrder: z.coerce.number().int().min(0).max(999).optional(),
  })
  .refine((l) => l.basis !== "percent" || Number(l.value) <= EXTRA_COST_MAX_PERCENT, { path: ["value"], message: "percent_too_high" });

/** Extra cost lines of one item or Product, or the workspace defaults. The database rounds and adds them up. */
export const extraCostsSchema = z
  .array(extraCostLineSchema)
  .max(EXTRA_COST_MAX_LINES, "too_many")
  .transform((lines) => lines.map((l, i) => ({ ...l, sortOrder: l.sortOrder ?? i })));

export const defaultExtraCostsSchema = z.object({
  lines: extraCostsSchema,
  /** updatedAt the list was loaded with; null = it was empty. */
  expectedUpdatedAt: z.string().datetime({ offset: true }).nullable(),
});

const taxCodeSchema = emptyToNull(z.string().trim().regex(/^[A-Za-z0-9._ -]{1,40}$/));

const productFields = {
  sku: skuSchema,
  name: z.string().trim().min(1).max(200),
  description: optionalText(5000),
  brand: optionalText(120),
  // Canonical Title Case (same rule as the products_05_normalize_category trigger).
  category: optionalText(CATEGORY_MAX_LENGTH).transform(normalizeCategory),
  barcode: emptyToNull(z.string().trim().regex(/^[\x20-\x7E]{1,128}$/, "invalid_barcode")),
  barcodeType: emptyToNull(z.enum(BARCODE_TYPES)),
  uom: z.string().trim().toLowerCase().regex(/^[a-z]{1,10}$/, "invalid_uom").default("ea"),
  /** Older name of purchaseCost, used when purchaseCost is left out. The full cost is calculated, never typed in. */
  costPrice: emptyToNull(moneySchema),
  /** What the item costs to buy, before extra costs. Not for Products: their cost comes from the components. */
  purchaseCost: z.preprocess((v) => (v === "" ? null : v), moneySchema.nullable().optional()),
  mrp: emptyToNull(moneySchema),
  sellingPrice: emptyToNull(moneySchema),
  weight: emptyToNull(measurementSchema),
  weightUnit: z.enum(WEIGHT_UNITS).default("kg"),
  length: emptyToNull(measurementSchema),
  width: emptyToNull(measurementSchema),
  height: emptyToNull(measurementSchema),
  dimensionUnit: z.enum(DIMENSION_UNITS).default("cm"),
  hsnSac: emptyToNull(z.string().trim().regex(/^[0-9]{2,8}$/, "invalid_hsn_sac")),
  taxCode: taxCodeSchema,
  taxProfileId: emptyToNull(z.guid()),
  reorderPoint: z.coerce.number().int().min(0).max(1_000_000_000).default(0),
  variantOf: emptyToNull(z.guid()),
  variantAttributes: variantAttributesSchema,
  trackInventory: z.boolean().default(true),
};

const expiryWarningDaysSchema = z.coerce.number().int().min(1).max(365);
const stockingFields = {
  trackExpiry: z.boolean().default(false),
  expiryWarningDays: expiryWarningDaysSchema.default(30),
  replenishmentMode: z.enum(REPLENISHMENT_MODES).default("keep_in_stock"),
};

type ItemTypeFields = { itemKind?: ItemKind; isTransportService?: boolean; serviceTaxMode?: ServiceTaxMode; trackExpiry?: boolean };

/** Same rules as the CHECKs on public.products. Skipped when the form leaves the type unchanged: the action knows the saved one. */
function checkItemType(value: ItemTypeFields, ctx: z.RefinementCtx): void {
  if (value.itemKind === undefined) return;
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (value.itemKind !== "service") {
    if (value.isTransportService) issue("isTransportService", "service_only");
    if (value.serviceTaxMode === "same_as_goods") issue("serviceTaxMode", "service_only");
  } else if (value.trackExpiry) {
    issue("trackExpiry", "service_holds_no_stock");
  }
}

type BarcodeFields = { barcode: string | null; barcodeType: (typeof BARCODE_TYPES)[number] | null };

function checkBarcode(value: BarcodeFields, ctx: z.RefinementCtx): void {
  if (value.barcodeType && !value.barcode) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["barcode"], message: "required" });
  }
  if (value.barcode && value.barcodeType && !isValidGtin(value.barcode, value.barcodeType)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["barcode"], message: "invalid_check_digit" });
  }
}

export const productCreateSchema = z
  .object({
    ...productFields,
    ...stockingFields,
    itemKind: z.enum(ITEM_KINDS).default("goods"),
    isTransportService: z.boolean().default(false),
    serviceTaxMode: z.enum(SERVICE_TAX_MODES).default("standard"),
    extraCosts: extraCostsSchema.default([]),
    isBundle: z.boolean().default(false),
    bundleItems: z.array(bundleItemSchema).max(BUNDLE_MAX_COMPONENTS).default([]),
  })
  .superRefine((value, ctx) => {
    checkBarcode(value, ctx);
    checkItemType(value, ctx);
    if (value.isBundle && value.itemKind !== "goods") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["itemKind"], message: "product_is_goods" });
    }
    if (value.isBundle && value.purchaseCost) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["purchaseCost"], message: "product_cost_calculated" });
    }
    if (value.isBundle && value.bundleItems.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bundleItems"], message: "required" });
    }
    if (!value.isBundle && value.bundleItems.length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bundleItems"], message: "not_a_bundle" });
    }
    const ids = value.bundleItems.map((i) => i.componentProductId.toLowerCase());
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bundleItems"], message: "duplicate_component" });
    }
    // Products made from items hold no stock: their items are the ones with batches.
    if (value.trackExpiry && value.itemKind !== "service" && (value.isBundle || !value.trackInventory)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["trackExpiry"], message: value.isBundle ? "bundle_cannot_track_expiry" : "needs_stock_tracking" });
    }
    if (value.isBundle && value.variantOf) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["variantOf"], message: "bundle_cannot_be_variant" });
    }
  })
  // Bundles are virtual: availability is derived from components. Services hold no stock.
  .transform((value) => ({ ...value, trackInventory: value.isBundle || value.itemKind === "service" ? false : value.trackInventory }));

export const BULK_TAX_CODE_MAX = 100;

/** Bulk "Set tax code": null = no code (the default rate applies). */
export const productTaxCodeBulkSchema = z.object({
  taxCode: taxCodeSchema,
  products: z
    .array(z.object({ productId: z.guid(), expectedUpdatedAt: z.string().datetime({ offset: true }) }))
    .min(1, "required")
    .max(BULK_TAX_CODE_MAX, "too_many")
    .refine((rows) => new Set(rows.map((r) => r.productId.toLowerCase())).size === rows.length, "duplicate"),
});

export const productUpdateSchema = z
  .object({
    productId: z.guid(),
    /** updated_at the form was loaded with (required); a mismatch returns `stale` instead of overwriting. */
    expectedUpdatedAt: z.string().datetime({ offset: true }),
    ...productFields,
    /** Left out = unchanged, so a form that does not show these settings never resets them. */
    trackExpiry: z.boolean().optional(),
    expiryWarningDays: expiryWarningDaysSchema.optional(),
    replenishmentMode: z.enum(REPLENISHMENT_MODES).optional(),
    itemKind: z.enum(ITEM_KINDS).optional(),
    isTransportService: z.boolean().optional(),
    serviceTaxMode: z.enum(SERVICE_TAX_MODES).optional(),
    /** The whole list; [] removes every line. */
    extraCosts: extraCostsSchema.optional(),
    /** Products only: the whole recipe, saved together with the rest. Left out = unchanged. */
    bundleItems: z.array(bundleItemSchema).min(1, "required").max(BUNDLE_MAX_COMPONENTS, "too_many").optional(),
  })
  .superRefine(checkBarcode)
  .superRefine(checkItemType)
  .superRefine((v, ctx) => {
    if (v.trackExpiry && v.itemKind !== "service" && !v.trackInventory) ctx.addIssue({ code: "custom", path: ["trackExpiry"], message: "needs_stock_tracking" });
    const ids = (v.bundleItems ?? []).map((i) => i.componentProductId.toLowerCase());
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", path: ["bundleItems"], message: "duplicate_component" });
    if (ids.includes(v.productId.toLowerCase())) ctx.addIssue({ code: "custom", path: ["bundleItems"], message: "self_reference" });
  });

export const productDeleteSchema = z.object({
  productId: z.guid(),
  expectedUpdatedAt: z.string().datetime({ offset: true }),
});

export const bundleItemsSchema = z
  .object({
    bundleProductId: z.guid(),
    items: z.array(bundleItemSchema).min(1).max(BUNDLE_MAX_COMPONENTS),
  })
  .superRefine((value, ctx) => {
    const ids = value.items.map((i) => i.componentProductId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["items"], message: "duplicate_component" });
    }
    if (ids.includes(value.bundleProductId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["items"], message: "self_reference" });
    }
  });

export const productImageRemoveSchema = z.object({
  productId: z.guid(),
  imageId: z.guid(),
});

export const productImageOrderSchema = z.object({
  productId: z.guid(),
  imageIds: z.array(z.guid()).min(1).max(8),
});

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------
const addressSchema = z
  .object({
    line1: optionalText(200),
    city: optionalText(100),
    region: optionalText(100),
    postalCode: optionalText(20),
    countryCode: emptyToNull(z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/)),
  })
  .prefault({});

export const warehouseCreateSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/),
  name: z.string().trim().min(2).max(80),
  isRetailStore: z.boolean().default(false),
  address: addressSchema,
});

export const warehouseUpdateSchema = z.object({
  warehouseId: z.guid(),
  name: z.string().trim().min(2).max(80),
  isRetailStore: z.boolean(),
  address: addressSchema,
});

export const binCreateSchema = z.object({
  warehouseId: z.guid(),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9._-]{0,31}$/),
  name: optionalText(80),
});

export const binUpdateSchema = z.object({
  binId: z.guid(),
  name: optionalText(80),
  isActive: z.boolean(),
});

// ---------------------------------------------------------------------------
// Batches (products with expiry tracking)
// ---------------------------------------------------------------------------
/** A real calendar day. Expiry dates are plain dates in the workspace's time zone, never timestamps. */
export const calendarDaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "invalid_date")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
  }, "invalid_date");

/** Same limits as the CHECKs on public.stock_batches. */
export const batchNumberSchema = z.string().trim().min(1, "required").max(60, "too_long").refine((v) => !/\p{C}/u.test(v), "control_characters");
const expiryDateSchema = calendarDaySchema.refine((v) => v >= "2000-01-01" && v <= "2100-12-31", "date_out_of_range");

export const batchFields = {
  /** An existing batch, or a batch number with its expiry date. */
  batchId: emptyToNull(z.guid()),
  batchNumber: emptyToNull(batchNumberSchema),
  expiryDate: emptyToNull(expiryDateSchema),
  mfgDate: emptyToNull(calendarDaySchema),
};
type BatchFields = { batchId: string | null; batchNumber: string | null; expiryDate: string | null; mfgDate: string | null };

export function checkBatchIdentity(v: BatchFields, ctx: z.RefinementCtx): void {
  if (v.batchId) return;
  if (!v.batchNumber) ctx.addIssue({ code: "custom", path: ["batchNumber"], message: "required" });
  if (!v.expiryDate) ctx.addIssue({ code: "custom", path: ["expiryDate"], message: "required" });
  if (v.mfgDate && v.expiryDate && v.mfgDate > v.expiryDate) ctx.addIssue({ code: "custom", path: ["mfgDate"], message: "mfg_after_expiry" });
}

export const STOCK_BATCHES_MAX = 200;
const batchKey = (b: BatchFields) => b.batchId ?? `${b.batchNumber?.toLowerCase()}|${b.expiryDate}`;

/**
 * How a movement splits over batches; the quantities add up to the movement (checked in SQL). Whether a product needs
 * batches is only known to the database, which answers `batch_required` or `batch_invalid`.
 */
export const stockBatchesSchema = z
  .array(z.object({ ...batchFields, quantity: quantitySchema }).strict().superRefine(checkBatchIdentity))
  .max(STOCK_BATCHES_MAX, "too_many")
  .refine((rows) => new Set(rows.map(batchKey)).size === rows.length, "duplicate_batch")
  .default([]);

/** Parts of a mixed parcel: the same batch may have good and damaged units. */
export const bucketBatchesSchema = z
  .array(z.object({ ...batchFields, bucket: z.enum(["available", "damaged"]), quantity: quantitySchema }).strict().superRefine(checkBatchIdentity))
  .max(STOCK_BATCHES_MAX, "too_many")
  .refine((rows) => new Set(rows.map((b) => `${b.bucket}|${batchKey(b)}`)).size === rows.length, "duplicate_batch")
  .default([]);

type BatchInput = BatchFields & { quantity?: string; bucket?: string; productId?: string };
/** Validated batches -> the jsonb argument of the stock RPCs; null when there are none. */
export function toRpcBatches(batches: readonly BatchInput[]): Record<string, string>[] | null {
  if (batches.length === 0) return null;
  return batches.map((b) => {
    const row: Record<string, string> = {};
    if (b.productId) row.product_id = b.productId;
    if (b.bucket) row.bucket = b.bucket;
    if (b.batchId) row.batch_id = b.batchId;
    else {
      if (b.batchNumber) row.batch_number = b.batchNumber;
      if (b.expiryDate) row.expiry_date = b.expiryDate;
      if (b.mfgDate) row.mfg_date = b.mfgDate;
    }
    if (b.quantity) row.quantity = b.quantity;
    return row;
  });
}

// ---------------------------------------------------------------------------
// Stock movements
// ---------------------------------------------------------------------------
const reasonSchema = z.string().trim().min(1).max(200);
const notesSchema = optionalText(1000);

export const stockAdjustSchema = z
  .object({
    warehouseId: z.guid(),
    productId: z.guid(),
    bucket: z.enum(["available", "damaged"]).default("available"),
    movementType: z.enum(["opening", "receipt", "adjustment"]),
    quantityDelta: quantityDeltaSchema,
    reason: optionalText(200),
    notes: notesSchema,
    batches: stockBatchesSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((value, ctx) => {
    if (value.movementType !== "adjustment") {
      if (value.quantityDelta.startsWith("-")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["quantityDelta"], message: "must_be_positive" });
      }
      if (value.bucket !== "available") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["bucket"], message: "receipts_are_available" });
      }
    } else if (!value.reason) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "required" });
    }
  });

export const stockMoveBucketSchema = z
  .object({
    warehouseId: z.guid(),
    productId: z.guid(),
    fromBucket: z.enum(["available", "damaged"]),
    toBucket: z.enum(["available", "damaged"]),
    quantity: quantitySchema,
    reason: reasonSchema,
    notes: notesSchema,
    batches: stockBatchesSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .refine((v) => v.fromBucket !== v.toBucket, { path: ["toBucket"], message: "same_bucket" });

export const stockTransferDispatchSchema = z
  .object({
    fromWarehouseId: z.guid(),
    toWarehouseId: z.guid(),
    productId: z.guid(),
    quantity: quantitySchema,
    notes: notesSchema,
    /** Empty = first expiry first, unexpired units only. */
    batches: stockBatchesSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .refine((v) => v.fromWarehouseId !== v.toWarehouseId, { path: ["toWarehouseId"], message: "same_warehouse" });

export const stockTransferReceiveSchema = z
  .object({
    transferId: z.guid(),
    damagedQuantity: nonNegativeQuantitySchema.default("0"),
    /** Units that never arrived (written off; booked nowhere). A note is required. */
    lostQuantity: nonNegativeQuantitySchema.default("0"),
    notes: notesSchema,
    /** Needed only when a parcel with several batches has damaged or lost units: then every unit that arrived, good and damaged. */
    batches: bucketBatchesSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    if (!/^0+(\.0+)?$/.test(v.lostQuantity) && !v.notes) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["notes"], message: "required" });
    }
  });

export const stockTransferCancelSchema = z.object({
  transferId: z.guid(),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
});

export const RETURN_REFERENCE_TYPES = ["order", "rma", "manual"] as const;

/**
 * Customer return. A reference is all-or-nothing (type + id); an `order` reference is validated
 * in SQL against the order's shipped-minus-returned quantity (OM049). Damaged returns need a reason.
 */
export const stockReturnSchema = z
  .object({
    warehouseId: z.guid(),
    productId: z.guid(),
    quantity: quantitySchema,
    condition: z.enum(["resellable", "damaged"]),
    referenceType: emptyToNull(z.enum(RETURN_REFERENCE_TYPES)),
    referenceId: emptyToNull(z.string().trim().regex(/^[\x20-\x7E]{1,120}$/, "invalid_reference")),
    channel: emptyToNull(z.string().trim().regex(/^[a-z0-9_]{1,40}$/)),
    reason: optionalText(200),
    notes: notesSchema,
    batches: stockBatchesSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    if ((v.referenceType === null) !== (v.referenceId === null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["referenceId"], message: "reference_pair" });
    }
    if (v.channel !== null && v.referenceType !== "order") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["channel"], message: "channel_needs_order" });
    }
    if (v.condition === "damaged" && !v.reason) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "required" });
    }
  });

export const stockReorderSchema = z.object({
  warehouseId: z.guid(),
  productId: z.guid(),
  /** null = fall back to the product's default reorder point. */
  reorderPoint: emptyToNull(nonNegativeQuantitySchema),
  reorderQty: emptyToNull(quantitySchema),
  binId: emptyToNull(z.guid()),
});

// ---------------------------------------------------------------------------
// Read filters (URL search params)
// ---------------------------------------------------------------------------
/** URL flag: only "true" / "1" are on (z.coerce.boolean would turn "false" into true). */
const flagSchema = z.preprocess((v) => v === true || v === "true" || v === "1", z.boolean());

export const PRODUCT_SORTS = ["sku", "name", "updatedAt", "available"] as const;

/**
 * What a product is being picked for. sell: orders, quotes, POS and price lists; purchase: purchase orders and supplier returns;
 * stock: counts and transfers; component: the recipe of a Product; publish: marketplaces.
 */
export const PRODUCT_PURPOSES = ["sell", "purchase", "stock", "component", "publish"] as const;
export type ProductPurpose = (typeof PRODUCT_PURPOSES)[number];

export const productListFiltersSchema = z.object({
  q: z.string().trim().max(200).optional(),
  category: z.string().trim().max(120).optional(),
  brand: z.string().trim().max(120).optional(),
  kind: z.enum(["all", "simple", "parent", "variant", "bundle"]).default("all"),
  /** Items (bought or made) or Products (put together from items). */
  section: z.enum(["items", "products"]).optional(),
  itemKind: z.enum(ITEM_KINDS).optional(),
  purpose: z.enum(PRODUCT_PURPOSES).optional(),
  /** "none" = no code, "unknown" = a code without a rate, "code:GST5" = that code (capitals ignored). */
  tax: z.string().trim().regex(/^(none|unknown|code:[A-Za-z0-9._ -]{1,40})$/, "invalid_tax_filter").optional(),
  /** `manual:<id>` or `channel:<id>`: narrows `listing` and `stockAttention` to one store. */
  store: z.string().trim().regex(STORE_REF_PATTERN, "invalid_store").optional(),
  /** "nowhere" ignores the store. */
  listing: z.enum(["listed", "unlisted", "nowhere"]).optional(),
  /** A site shows more than we have, or differs from what sync should have sent, or the SKU runs low. */
  stockAttention: flagSchema,
  lowStockOnly: flagSchema,
  sort: z.enum(PRODUCT_SORTS).default("sku"),
  dir: z.enum(["asc", "desc"]).default("asc"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const stockLevelFiltersSchema = z.object({
  q: z.string().trim().max(200).optional(),
  warehouseId: z.guid().optional(),
  lowStockOnly: flagSchema,
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

/** Every movement type the ledger accepts (stock_ledger_movement_type_check, last changed by migration 038). */
export const LEDGER_MOVEMENT_TYPES = [
  "opening", "receipt", "adjustment", "bucket_move", "transfer_out", "transfer_in", "transfer_receive", "transfer_cancel",
  "return", "reservation", "sale", "release", "sale_reversal", "purchase_receipt", "stock_count", "supplier_return",
] as const;
export type LedgerMovementType = (typeof LEDGER_MOVEMENT_TYPES)[number];

const ledgerCursorSchema = z.string().regex(/^\d{1,18}$/);

export const ledgerFiltersSchema = z.object({
  productId: z.guid().optional(),
  warehouseId: z.guid().optional(),
  transferId: z.guid().optional(),
  movementType: z.enum(LEDGER_MOVEMENT_TYPES).optional(),
  /** Keyset cursor: ledger seq of the last row on the previous page. */
  beforeSeq: ledgerCursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/** Product drawer, Inventory tab: adjustments only unless `allMovements`. */
export const productMovementsSchema = z.object({
  productId: z.guid(),
  allMovements: z.boolean().default(false),
  beforeSeq: ledgerCursorSchema.optional(),
});

export const transferListFiltersSchema = z.object({
  status: z.enum(["in_transit", "received", "cancelled"]).optional(),
  warehouseId: z.guid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const alertListFiltersSchema = z.object({
  status: z.enum(["open", "resolved"]).default("open"),
  warehouseId: z.guid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export type DefaultExtraCostsInput = z.input<typeof defaultExtraCostsSchema>;
export type ProductCreateInput = z.input<typeof productCreateSchema>;
export type ProductUpdateInput = z.input<typeof productUpdateSchema>;
export type ProductListFilters = z.infer<typeof productListFiltersSchema>;
export type StockLevelFilters = z.infer<typeof stockLevelFiltersSchema>;
export type LedgerFilters = z.infer<typeof ledgerFiltersSchema>;
export type TransferListFilters = z.infer<typeof transferListFiltersSchema>;
export type AlertListFilters = z.infer<typeof alertListFiltersSchema>;
