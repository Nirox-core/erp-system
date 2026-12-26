/** Stage 3A forms, server actions and filters: batches, buying list, stock counts. Client-safe; tenant and role are never inputs. */
import { z } from "zod";

import { batchFields, checkBatchIdentity, idempotencyKeySchema, moneySchema, nonNegativeQuantitySchema, quantitySchema } from "../catalog/schemas.ts";
import { STOCK_COUNT_STATUSES } from "./counts.ts";

const uuid = z.guid();
const isoTime = z.string().datetime({ offset: true });
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
/** The buying list key gets a ":po" suffix and must still fit in 100 characters. */
const shortKey = idempotencyKeySchema.refine((v) => v.length <= 96, "key_too_long");
const flag = z.preprocess((v) => v === true || v === "true" || v === "1", z.boolean());
const page = { page: z.coerce.number().int().min(1).max(10_000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) };

export const COUNT_LINES_PER_SAVE = 500;

// --- batches ----------------------------------------------------------------
export const productBatchFiltersSchema = z.object({
  productId: uuid,
  warehouseId: uuid.optional(),
  /** Also batches with no units left (history). */
  includeEmpty: flag,
});

export const expiringBatchFiltersSchema = z.object({
  warehouseId: uuid.optional(),
  q: z.string().trim().max(200).optional(),
  /** Rows per list; `totals` always counts everything. */
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const orderReallocateSchema = z
  .object({ orderId: uuid, expectedUpdatedAt: isoTime, idempotencyKey: shortKey })
  .strict();

// --- buying list ------------------------------------------------------------
export const buyingListFiltersSchema = z.object({ warehouseId: uuid.optional() });

export const buyingListDraftSchema = z
  .object({
    /** The preferred supplier of the group, or the one chosen for "Unassigned Supplier". */
    supplierId: uuid,
    warehouseId: uuid,
    notes: text(1000),
    lines: z
      .array(
        z
          .object({
            productId: uuid,
            quantity: quantitySchema,
            /** What the list suggested when it was opened: a different figure by now means someone else drafted or sold. */
            suggestedQty: quantitySchema,
            /** Left out = the supplier's price, else our own cost, else 0 (named in `unpricedSkus`). */
            unitPrice: moneySchema.nullish().transform((v) => v ?? null),
          })
          .strict()
      )
      .min(1, "required")
      .max(200, "too_many")
      .refine((v) => new Set(v.map((l) => l.productId.toLowerCase())).size === v.length, "duplicate_product"),
    idempotencyKey: shortKey,
  })
  .strict();

// --- stock counts -----------------------------------------------------------
export const stockCountCreateSchema = z
  .object({
    warehouseId: uuid,
    /** Only products assigned to this bin. */
    binId: uuid.nullish().transform((v) => v ?? null),
    /** Only these products; empty = everything on the shelf. */
    productIds: z.array(uuid).max(500, "too_many").default([]),
    notes: text(1000),
    idempotencyKey: shortKey,
  })
  .strict();

const countLine = z
  .object({
    lineId: uuid.nullish().transform((v) => v ?? null),
    /** Something on the shelf that the list does not have. */
    productId: uuid.nullish().transform((v) => v ?? null),
    ...batchFields,
    countedQty: nonNegativeQuantitySchema,
    reason: text(200),
    /** Counted again after a movement: the stock on hand shown next to the line. Only accepted while that still holds. */
    seenQty: nonNegativeQuantitySchema.nullish().transform((v) => v ?? null),
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.lineId === null) === (v.productId === null)) ctx.addIssue({ code: "custom", path: ["productId"], message: "line_or_product" });
    const hasBatch = v.batchId !== null || v.batchNumber !== null || v.expiryDate !== null || v.mfgDate !== null;
    if (hasBatch && v.lineId !== null) ctx.addIssue({ code: "custom", path: ["batchNumber"], message: "line_has_batch" });
    // Whether the product needs a batch is known to the database (`batch_required`).
    else if (hasBatch) checkBatchIdentity(v, ctx);
  });

export const stockCountSaveSchema = z
  .object({ sessionId: uuid, lines: z.array(countLine).min(1, "required").max(COUNT_LINES_PER_SAVE, "too_many") })
  .strict();

export const stockCountSubmitSchema = z
  .object({
    sessionId: uuid,
    expectedUpdatedAt: isoTime,
    /** Submit although some lines are not counted; they are left alone, never set to zero. */
    allowUncounted: z.boolean().default(false),
  })
  .strict();

export const stockCountApproveSchema = z.object({ sessionId: uuid, expectedUpdatedAt: isoTime, idempotencyKey: shortKey }).strict();

export const stockCountCancelSchema = z
  .object({ sessionId: uuid, expectedUpdatedAt: isoTime, reason: z.string().trim().min(3).max(200) })
  .strict();

export const stockCountFiltersSchema = z.object({
  status: z.enum(STOCK_COUNT_STATUSES).optional(),
  warehouseId: uuid.optional(),
  ...page,
});

export type BuyingListDraftInput = z.input<typeof buyingListDraftSchema>;
export type StockCountSaveInput = z.input<typeof stockCountSaveSchema>;
