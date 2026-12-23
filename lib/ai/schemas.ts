/** Phase 9 inputs. Client-safe. Tenant, role, provider, model and credit cost are never inputs. */
import { z } from "zod";

import { moneySchema, quantitySchema } from "../catalog/schemas.ts";
import { documentKeySchema } from "../procurement/schemas.ts";

const uuid = z.string().uuid();
export const COPILOT_QUESTION_MAX = 1000;
export const LISTING_MARKETPLACES = ["amazon", "flipkart", "shopify", "woocommerce"] as const;
export type ListingMarketplace = (typeof LISTING_MARKETPLACES)[number];
export const DIGEST_KINDS = ["daily", "weekly"] as const;
export type DigestKind = (typeof DIGEST_KINDS)[number];
/** Below next.config's 6 MB server action limit, with room for the form fields. */
export const BILL_MAX_BYTES = 5 * 1024 * 1024;

export const copilotAskSchema = z.object({
  question: z.string().trim().min(3).max(COPILOT_QUESTION_MAX),
  /** Omit to start a new conversation. */
  conversationId: uuid.nullish(),
  /** One per submit; a repeat returns the first answer and costs nothing. */
  requestKey: documentKeySchema,
}).strict();
export const conversationIdSchema = z.object({ conversationId: uuid }).strict();

export const digestSchema = z.object({
  kind: z.enum(DIGEST_KINDS).default("daily"),
  /** Rebuild today's (this week's) findings instead of returning the cached row. */
  refresh: z.boolean().default(false),
  /** Also raise the in-app "digest ready" alert. */
  notify: z.boolean().default(false),
}).strict();

export const forecastSchema = z.object({
  horizonDays: z.number().int().min(7).max(180).default(30),
  safetyDays: z.number().int().min(0).max(60).default(7),
  /** Omit for the 200 best-selling SKUs. */
  productIds: z.array(uuid).min(1).max(300).optional(),
  /** false = numbers and computed explanations only, no credits. */
  explain: z.boolean().default(true),
  requestKey: documentKeySchema,
}).strict();

export const forecastDraftPoSchema = z.object({
  forecastRunId: uuid,
  supplierId: uuid,
  warehouseId: uuid,
  idempotencyKey: documentKeySchema,
  /** Omit to use the run's recommended quantities for this supplier. */
  lines: z.array(z.object({ productId: uuid, quantity: quantitySchema, unitPrice: moneySchema }).strict()).min(1).max(200)
    .refine((v) => new Set(v.map((l) => l.productId)).size === v.length, "duplicate_product").optional(),
}).strict();

export const listingOptimizeSchema = z.object({
  productId: uuid, marketplace: z.enum(LISTING_MARKETPLACES),
  /** Extra facts or tone, e.g. "gift pack of 2". */
  note: z.string().trim().max(300).default(""),
  requestKey: documentKeySchema,
}).strict();

export const billUploadSchema = z.object({ supplierId: uuid.nullable(), requestKey: documentKeySchema }).strict();
export const usageDaysSchema = z.number().int().min(1).max(90).catch(30);
