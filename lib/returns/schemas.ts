/** Returns desk, refund and claim inputs. Client-safe; tenant, prices and refundable amounts are never inputs. */
import { z } from "zod";

import {
  batchFields, checkBatchIdentity, idempotencyKeySchema, moneySchema, nonNegativeQuantitySchema, quantitySchema, STOCK_BATCHES_MAX,
} from "../catalog/schemas.ts";

export const RETURN_STATUSES = ["requested", "received", "inspected", "approved", "resolved", "rejected", "cancelled"] as const;
export type ReturnStatus = (typeof RETURN_STATUSES)[number];
export const RETURN_SOURCES = ["customer", "marketplace", "pos", "b2b"] as const;
export type ReturnSource = (typeof RETURN_SOURCES)[number];
export const RETURN_RESOLUTIONS = ["refund", "exchange", "marketplace_claim"] as const;
export type ReturnResolution = (typeof RETURN_RESOLUTIONS)[number];
export const CLAIM_STATUSES = ["draft", "submitted", "under_review", "approved", "rejected", "reimbursed"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export const REFUND_METHODS = ["cash", "upi", "card", "bank_transfer"] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

/** Where a claim can go next; the database enforces the same chain. */
export const CLAIM_NEXT: Record<ClaimStatus, readonly ClaimStatus[]> = {
  draft: ["submitted"],
  submitted: ["under_review"],
  under_review: ["approved", "rejected"],
  approved: ["reimbursed"],
  rejected: [],
  reimbursed: [],
};

const uuid = z.guid();
const isoTime = z.string().datetime({ offset: true });
/** The database adds a suffix for each document it creates, and those keys stop at 100 characters. */
export const returnKeySchema = idempotencyKeySchema.refine((v) => v.length <= 90, "key_too_long");
const text = (max: number) =>
  z.string().trim().max(max, "too_long").nullish().transform((v) => v || null);
const reason = z.string().trim().min(3, "required").max(300, "too_long");
const positiveMoney = moneySchema.refine((v) => /[1-9]/.test(v), "must_be_positive");
const claimReference = z.string().trim().regex(/^[\x20-\x7E]{2,80}$/, "invalid_claim_reference");
export const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ./_-]{3,63}$/;
const reference = z.preprocess((v) => (v === "" || v === undefined ? null : v), z.string().trim().regex(REFERENCE_PATTERN, "invalid_reference_utr").nullable()).prefault(null);

export const returnCreateSchema = z
  .object({
    orderId: uuid,
    reason,
    notes: text(1000),
    items: z
      .array(z.object({ orderItemId: uuid, /** One product of a combo; omit for whole sets. */ componentProductId: uuid.nullish(), quantity: quantitySchema }).strict())
      .min(1, "required")
      .max(200, "too_many")
      .refine((v) => new Set(v.map((i) => `${i.orderItemId}:${i.componentProductId ?? ""}`)).size === v.length, "duplicate_line"),
    idempotencyKey: returnKeySchema,
  })
  .strict();

export const returnReceiveSchema = z
  .object({
    returnRequestId: uuid,
    expectedUpdatedAt: isoTime,
    items: z
      .array(z.object({ itemId: uuid, goodQty: nonNegativeQuantitySchema, damagedQty: nonNegativeQuantitySchema }).strict())
      .max(500, "too_many")
      .refine((v) => new Set(v.map((i) => i.itemId)).size === v.length, "duplicate_line"),
    /** Products with expiry tracking: the batch on each pack in hand. */
    batches: z
      .array(z.object({ productId: uuid, bucket: z.enum(["available", "damaged"]), ...batchFields, quantity: quantitySchema }).strict().superRefine(checkBatchIdentity))
      .max(STOCK_BATCHES_MAX, "too_many")
      .default([]),
    /** Finish grading although units are missing; the reason is then required. */
    complete: z.boolean().default(false),
    reason: text(300),
    idempotencyKey: returnKeySchema,
  })
  .strict()
  .refine((v) => v.complete || v.items.some((i) => /[1-9]/.test(i.goodQty + i.damagedQty)), { path: ["items"], message: "nothing_received_yet" });

/** Refund rule shared by both refund forms: a reference for every method but cash, a register only for cash. */
function checkRefund(v: { method?: RefundMethod | null; reference: string | null; registerId?: string | null; amount?: string | null }, ctx: z.RefinementCtx): void {
  if (!v.method) {
    if (v.reference || v.registerId || v.amount) ctx.addIssue({ code: "custom", path: ["method"], message: "required" });
    return;
  }
  if (v.method === "cash" && v.reference) ctx.addIssue({ code: "custom", path: ["reference"], message: "invalid" });
  if (v.method !== "cash" && !v.reference) ctx.addIssue({ code: "custom", path: ["reference"], message: "required" });
  if (v.method !== "cash" && v.registerId) ctx.addIssue({ code: "custom", path: ["registerId"], message: "invalid" });
}

const resolveBase = { returnRequestId: uuid, expectedUpdatedAt: isoTime, idempotencyKey: returnKeySchema };
export const returnResolveSchema = z.discriminatedUnion("resolution", [
  z
    .object({
      ...resolveBase,
      resolution: z.literal("refund"),
      /** Link a credit note that was already issued for these goods instead of issuing one. */
      creditNoteId: uuid.nullish(),
      /** Omit only when the buyer is owed nothing (unpaid invoice, or the marketplace pays). */
      method: z.enum(REFUND_METHODS).nullish(),
      /** Omit for everything that is owed. */
      amount: positiveMoney.nullish(),
      reference,
      registerId: uuid.nullish(),
    })
    .strict()
    .superRefine(checkRefund),
  z
    .object({
      ...resolveBase,
      resolution: z.literal("exchange"),
      /** Omit to send the same goods again. */
      lines: z
        .array(z.object({ productId: uuid, quantity: quantitySchema }).strict())
        .min(1)
        .max(100, "too_many")
        .refine((v) => new Set(v.map((l) => l.productId)).size === v.length, "duplicate_product")
        .nullish(),
      warehouseId: uuid.nullish(),
    })
    .strict(),
  z
    .object({
      ...resolveBase,
      resolution: z.literal("marketplace_claim"),
      claimedAmount: positiveMoney,
      /** With a reference the claim starts as submitted, without one as a draft. */
      claimReference: claimReference.or(z.literal("").transform(() => null)).nullish(),
      evidenceNotes: text(2000),
    })
    .strict(),
]);

export const returnCloseSchema = z
  .object({ returnRequestId: uuid, expectedUpdatedAt: isoTime, decision: z.enum(["cancelled", "rejected"]), reason, idempotencyKey: returnKeySchema })
  .strict();

/** A field that is left out keeps its value. */
export const claimUpdateSchema = z
  .object({
    claimId: uuid,
    expectedUpdatedAt: isoTime,
    status: z.enum(CLAIM_STATUSES).optional(),
    claimReference: claimReference.optional(),
    claimedAmount: positiveMoney.optional(),
    reimbursedAmount: positiveMoney.optional(),
    evidenceNotes: z.string().trim().max(2000, "too_long").optional(),
    idempotencyKey: returnKeySchema,
  })
  .strict()
  .refine((v) => (v.status === "reimbursed") === (v.reimbursedAmount !== undefined), { path: ["reimbursedAmount"], message: "required" });

export const orderRefundSchema = z
  .object({
    /** One or more; all must lead to the same invoice. */
    orderId: uuid.nullish(),
    invoiceId: uuid.nullish(),
    creditNoteId: uuid.nullish(),
    returnRequestId: uuid.nullish(),
    method: z.enum(REFUND_METHODS),
    amount: positiveMoney.nullish(),
    reference,
    registerId: uuid.nullish(),
    idempotencyKey: returnKeySchema,
  })
  .strict()
  .refine((v) => v.orderId || v.invoiceId || v.creditNoteId || v.returnRequestId, { path: ["invoiceId"], message: "required" })
  .superRefine(checkRefund);

const page = { page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1), pageSize: z.coerce.number().int().min(1).max(100).default(25).catch(25) };
const q = z.string().trim().max(120).optional().catch(undefined);
export const returnFiltersSchema = z.object({
  q,
  status: z.enum(RETURN_STATUSES).optional().catch(undefined),
  source: z.enum(RETURN_SOURCES).optional().catch(undefined),
  resolution: z.enum(RETURN_RESOLUTIONS).optional().catch(undefined),
  orderId: uuid.optional().catch(undefined),
  ...page,
});
export const claimFiltersSchema = z.object({
  q,
  status: z.enum(CLAIM_STATUSES).optional().catch(undefined),
  channel: z.string().regex(/^[a-z0-9_]{1,40}$/).optional().catch(undefined),
  ...page,
});

export type ReturnCreateInput = z.input<typeof returnCreateSchema>;
export type ReturnReceiveInput = z.input<typeof returnReceiveSchema>;
export type ReturnResolveInput = z.input<typeof returnResolveSchema>;
export type ReturnCloseInput = z.input<typeof returnCloseSchema>;
export type ClaimUpdateInput = z.input<typeof claimUpdateSchema>;
export type OrderRefundInput = z.input<typeof orderRefundSchema>;
