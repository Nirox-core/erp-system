/**
 * Zod schemas for Phase 4 marketplace server actions (client-safe: forms reuse them).
 * Money is a decimal string (NUMERIC(14,4)); quantities are integers. Tenant, role, and actor
 * never appear here: they come from the verified session in the action.
 */
import { z } from "zod";

import { CONNECTORS, CONNECTOR_IDS, MARKETPLACE_REGIONS } from "@/adapters/marketplace/registry";
import type { ConnectorId } from "@/adapters/marketplace/types";
import { idempotencyKeySchema, moneySchema } from "@/lib/catalog/schemas";

import { compareDecimal } from "./decimal";

export { idempotencyKeySchema };

export const connectorIdSchema = z.enum(CONNECTOR_IDS as [ConnectorId, ...ConnectorId[]]);
export const regionSchema = z.enum(MARKETPLACE_REGIONS);
const uuid = z.guid();
const channelQty = z.coerce.number().int().min(0).max(1_000_000);
const channelCap = z.coerce.number().int().min(1).max(1_000_000);
const displayName = z.string().trim().min(1).max(80).regex(/^[\x20-\x7e\u00a0-\uffff]+$/, "invalid_text");
const optionalIso = z.string().datetime({ offset: true }).optional();

/** Raw credential values; validated per connector in `parseConnectorCredentials`. */
export const credentialValuesSchema = z.record(z.string(), z.string().max(4096)).refine((v) => Object.keys(v).length <= 10, "too_many_fields");

export function parseConnectorCredentials(
  connectorId: ConnectorId,
  values: Record<string, string>
): { ok: true; values: Record<string, string> } | { ok: false; fieldErrors: Record<string, string[]> } {
  const def = CONNECTORS[connectorId];
  const fieldErrors: Record<string, string[]> = {};
  const out: Record<string, string> = {};
  for (const field of def.credentialFields) {
    const raw = values[field.key];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) fieldErrors[field.key] = ["required"];
    else if (value.length > field.maxLength || !field.pattern.test(value)) fieldErrors[field.key] = ["invalid"];
    else out[field.key] = value;
  }
  for (const key of Object.keys(values)) {
    if (!def.credentialFields.some((f) => f.key === key)) fieldErrors[key] = ["unknown_field"];
  }
  return Object.keys(fieldErrors).length ? { ok: false, fieldErrors } : { ok: true, values: out };
}

const stockSource = z.array(uuid).max(50).default([]);

export const connectionCreateSchema = z
  .object({
    connectorId: connectorIdSchema,
    region: regionSchema,
    mode: z.enum(["sandbox", "live"]),
    displayName: displayName.optional(),
    credentials: credentialValuesSchema.optional(),
    bufferStock: channelQty.default(0),
    maxListingQty: channelCap.nullable().default(null),
    inventorySyncEnabled: z.boolean().default(true),
    stockWarehouseIds: stockSource,
  })
  .superRefine((v, ctx) => {
    if (!CONNECTORS[v.connectorId].regions.includes(v.region)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["region"], message: "region_not_supported" });
    }
    if (v.connectorId === "sandbox_simulator" && v.mode !== "sandbox") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mode"], message: "sandbox_only" });
    }
    if (v.mode === "sandbox" && v.credentials && Object.keys(v.credentials).length > 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["credentials"], message: "sandbox_has_no_credentials" });
    }
    if (v.mode === "live" && !v.credentials) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["credentials"], message: "required" });
    }
  });

export const connectionUpdateSchema = z.object({
  connectionId: uuid,
  displayName: displayName.nullable().optional(),
  bufferStock: channelQty.optional(),
  maxListingQty: channelCap.nullable().optional(),
  inventorySyncEnabled: z.boolean().optional(),
  stockWarehouseIds: z.array(uuid).max(50).optional(),
  expectedUpdatedAt: optionalIso,
});

export const credentialRotateSchema = z.object({
  connectionId: uuid,
  credentials: credentialValuesSchema,
  expectedUpdatedAt: optionalIso,
});

export const connectionRefSchema = z.object({ connectionId: uuid });

export const connectionTestSchema = z.object({ connectionId: uuid, idempotencyKey: idempotencyKeySchema });

const externalSku = z.string().trim().min(1).max(100).regex(/^[\x20-\x7e]+$/, "invalid_sku");
const externalListingId = z.string().trim().min(1).max(120).regex(/^[\x20-\x7e]+$/, "invalid_listing_id");

export const skuMappingUpsertSchema = z.object({
  mappingId: uuid.optional(),
  connectionId: uuid,
  productId: uuid,
  externalSku,
  externalListingId: externalListingId.nullable().default(null),
  bufferStock: channelQty.nullable().default(null),
  maxListingQty: channelCap.nullable().default(null),
  inventorySyncEnabled: z.boolean().default(true),
});

export const skuMappingDeleteSchema = z.object({ mappingId: uuid });

/** Channel-specific compliance attributes (shape only; per-connector rules in compliance.ts). */
export const listingAttributesSchema = z
  .record(z.string(), z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]))
  .refine((v) => Object.keys(v).length <= 40, "too_many_attributes")
  .refine((v) => Object.keys(v).every((k) => /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(k)), "invalid_attribute_key")
  .default({});

const currency = z.string().regex(/^[A-Z]{3}$/, "invalid_currency");

const priceFields = {
  title: z.string().trim().min(1).max(200).nullable().default(null),
  sellingPrice: moneySchema.nullable().default(null),
  mrp: moneySchema.nullable().default(null),
  currency: currency.nullable().default(null),
  attributes: listingAttributesSchema,
};

function priceOrder(v: { sellingPrice: string | null; mrp: string | null }, ctx: z.RefinementCtx) {
  if (v.sellingPrice && v.mrp && compareDecimal(v.sellingPrice, v.mrp) > 0) {
    // Same rule as the DB CHECK channel_listings_price_le_mrp (exact decimal compare).
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["sellingPrice"], message: "price_above_mrp" });
  }
}

/** Listing wizard: creates the SKU mapping if needed plus a draft listing. */
export const listingDraftSchema = z
  .object({
    connectionId: uuid,
    productId: uuid,
    externalSku,
    ...priceFields,
    bufferStock: channelQty.nullable().default(null),
    maxListingQty: channelCap.nullable().default(null),
  })
  .superRefine(priceOrder);

export const listingUpdateSchema = z
  .object({ listingId: uuid, ...priceFields, expectedUpdatedAt: optionalIso })
  .superRefine(priceOrder);

export const listingRefSchema = z.object({ listingId: uuid });

export const listingOperationSchema = z.object({ listingId: uuid, idempotencyKey: idempotencyKeySchema });

export const syncJobRetrySchema = z.object({ jobId: uuid });

export const listingFiltersSchema = z.object({
  connectionId: uuid.optional(),
  status: z.enum(["draft", "queued", "live", "action_required", "rejected", "deactivating", "inactive", "error"]).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(10).max(100).default(25),
});

export const syncJobFiltersSchema = z.object({
  connectionId: uuid.optional(),
  listingId: uuid.optional(),
  status: z.enum(["queued", "running", "succeeded", "failed", "dead", "cancelled"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const syncLogFiltersSchema = z.object({
  connectionId: uuid.optional(),
  jobId: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export type ConnectionCreateInput = z.input<typeof connectionCreateSchema>;
export type ListingDraftInput = z.input<typeof listingDraftSchema>;
export type ListingFilters = z.infer<typeof listingFiltersSchema>;
export type SyncJobFilters = z.infer<typeof syncJobFiltersSchema>;
