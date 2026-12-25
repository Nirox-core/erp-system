/**
 * Zod schemas for My stores and hand listings (client-safe). Tenant, role, who checked a quantity and when never appear
 * here: they come from the verified session. The database repeats the https and range rules as CHECKs.
 */
import { z } from "zod";

import { STORE_REF_PATTERN } from "./store-ref.ts";

const uuid = z.guid();
const updatedAt = z.string().datetime({ offset: true });

/** https only, so a stored link can never run script or downgrade; blank = no link. */
export const httpsUrlSchema = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z
    .string()
    .trim()
    .max(500)
    .regex(/^https:\/\/[^\s<>"'`\\]+$/i, "https_only")
    .refine((v) => URL.canParse(v), "https_only")
    .nullable()
);

const storeName = z.string().trim().min(1).max(80).regex(/^[\x20-\x7e\u00a0-\uffff]+$/, "invalid_text");
export const storeRefSchema = z.string().regex(STORE_REF_PATTERN, "invalid_store");

export const manualStoreCreateSchema = z.object({ name: storeName, url: httpsUrlSchema });
export const manualStoreUpdateSchema = z.object({ storeId: uuid, name: storeName, url: httpsUrlSchema, expectedUpdatedAt: updatedAt });
export const manualStoreArchiveSchema = z.object({ storeId: uuid, archived: z.boolean(), expectedUpdatedAt: updatedAt });

export const WEBSITE_QTY_MAX = 1_000_000;

/** One SKU on one store. */
export const storeListingSaveSchema = z
  .object({
    productId: uuid,
    store: storeRefSchema,
    listed: z.boolean(),
    itemUrl: httpsUrlSchema,
    /** As read on the site; null = not checked. */
    websiteQty: z.number().int().min(0).max(WEBSITE_QTY_MAX).nullable(),
    /** updated_at of the row the form showed; null when there was none yet. */
    expectedUpdatedAt: updatedAt.nullable(),
  })
  .refine((v) => v.listed || v.websiteQty === null, { path: ["websiteQty"], message: "not_listed" });

/** Tick or untick several SKUs on one store. Other variants change only with `includeVariants`. */
export const storeListingBulkSchema = z.object({
  store: storeRefSchema,
  listed: z.boolean(),
  productIds: z.array(uuid).min(1).max(100),
  includeVariants: z.boolean().default(false),
});

export const publishStockSchema = z.object({ productId: uuid });
