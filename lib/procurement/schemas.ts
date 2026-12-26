/** Phase 8 procurement forms and server actions. Client-safe; tenant, totals and costs are never inputs. */
import { z } from "zod";

import { idempotencyKeySchema, moneySchema, quantitySchema, stockBatchesSchema } from "../catalog/schemas.ts";

export const PO_STATUSES = ["draft", "sent", "partially_received", "completed", "cancelled"] as const;
export type PurchaseOrderStatus = (typeof PO_STATUSES)[number];
export const PAYMENT_METHODS = ["bank_transfer", "upi", "card", "cash", "cheque", "other"] as const;

const uuid = z.guid();
const isoTime = z.string().datetime({ offset: true });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}, "invalid_date");
/** document_operations keys are capped at 100 characters. */
export const documentKeySchema = idempotencyKeySchema.refine((v) => v.length <= 100, "key_too_long");
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "invalid_currency");
const text = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
export const exchangeRateSchema = z.string().trim().regex(/^\d{1,7}(\.\d{1,10})?$/, "invalid_rate").refine((v) => /[1-9]/.test(v), "zero");
const taxRate = z.string().trim().regex(/^\d{1,3}(\.\d{1,4})?$/, "invalid_rate").refine((v) => Number(v) <= 100, "too_high");
const days = z.number().int().min(0).max(365);
const printable = z.string().trim().regex(/^[\x20-\x7E]{1,80}$/);

export const supplierContactSchema = z
  .object({
    name: text(120),
    email: z.union([z.literal(""), z.string().trim().email().max(254)]).nullish().transform((v) => v || null),
    phone: z.union([z.literal(""), z.string().trim().regex(/^[+0-9 ()-]{5,30}$/)]).nullish().transform((v) => v || null),
    address: text(500),
  })
  .strict();

export const supplierSaveSchema = z
  .object({
    supplierId: uuid.nullish(),
    expectedUpdatedAt: isoTime.nullish(),
    name: z.string().trim().min(1).max(160),
    currency,
    contact: supplierContactSchema.prefault({}),
    taxId: z.union([z.literal(""), z.string().trim().regex(/^[A-Za-z0-9 ./-]{2,40}$/, "invalid_tax_id")]).nullish().transform((v) => v || null),
    paymentTermsDays: days.default(30),
    leadTimeDays: days.default(7),
    notes: text(2000),
    /** The complete supplied-SKU list; omit to leave it unchanged. */
    products: z
      .array(
        z.object({
          productId: uuid,
          supplierSku: printable.nullish().or(z.literal("").transform(() => null)),
          defaultPrice: moneySchema.nullish(),
          leadTimeDays: days.nullish(),
          isPreferred: z.boolean().default(false),
        }).strict()
      )
      .max(500)
      .optional()
      .refine((v) => !v || new Set(v.map((p) => p.productId)).size === v.length, "duplicate_product"),
  })
  .strict()
  .refine((v) => !v.supplierId || v.expectedUpdatedAt, { path: ["expectedUpdatedAt"], message: "required" });

export const supplierDeleteSchema = z.object({ supplierId: uuid, expectedUpdatedAt: isoTime }).strict();

export const purchaseOrderSaveSchema = z
  .object({
    /** Edit a draft: id + expectedUpdatedAt. Create: idempotencyKey. */
    purchaseOrderId: uuid.nullish(),
    expectedUpdatedAt: isoTime.nullish(),
    idempotencyKey: documentKeySchema.nullish(),
    supplierId: uuid,
    warehouseId: uuid,
    currency,
    /** Base currency per 1 unit of PO currency. Empty = the workspace's saved rate. Locked on the PO. */
    exchangeRate: exchangeRateSchema.nullish(),
    shippingTotal: moneySchema.default("0"),
    expectedAt: day.nullish(),
    notes: text(2000),
    lines: z
      .array(
        z.object({
          productId: uuid,
          supplierSku: printable.nullish().or(z.literal("").transform(() => null)),
          quantity: quantitySchema,
          unitPrice: moneySchema,
          taxRate: taxRate.default("0"),
        }).strict()
      )
      .min(1)
      .max(200)
      .refine((v) => new Set(v.map((l) => l.productId)).size === v.length, "duplicate_product"),
  })
  .strict()
  .refine((v) => (v.purchaseOrderId ? Boolean(v.expectedUpdatedAt) : Boolean(v.idempotencyKey)), { path: ["idempotencyKey"], message: "required" });

export const purchaseOrderTransitionSchema = z
  .object({ purchaseOrderId: uuid, action: z.enum(["send", "cancel", "delete"]), reason: text(300), expectedUpdatedAt: isoTime })
  .strict()
  .refine((v) => v.action !== "cancel" || (v.reason?.length ?? 0) >= 3, { path: ["reason"], message: "required" });

/** Physical quantities only: no price, cost or total is accepted or returned. */
export const goodsReceiptSchema = z
  .object({
    purchaseOrderId: uuid,
    warehouseId: uuid.nullish(),
    reference: text(80),
    notes: text(1000),
    idempotencyKey: idempotencyKeySchema,
    lines: z
      .array(z.object({ itemId: uuid, quantity: quantitySchema, batches: stockBatchesSchema }).strict())
      .min(1)
      .max(200)
      .refine((v) => new Set(v.map((l) => l.itemId)).size === v.length, "duplicate_line"),
  })
  .strict();

export const supplierPaymentSchema = z
  .object({
    purchaseOrderId: uuid,
    amount: moneySchema.refine((v) => /[1-9]/.test(v), "zero"),
    /** Rate on the payment day, only for foreign-currency orders. Defaults to the PO's locked rate. */
    exchangeRate: exchangeRateSchema.nullish(),
    method: z.enum(PAYMENT_METHODS),
    reference: text(120),
    notes: text(1000),
    paidAt: day,
    idempotencyKey: documentKeySchema,
  })
  .strict();

export const supplierPaymentVoidSchema = z.object({ paymentId: uuid, reason: z.string().trim().min(3).max(300) }).strict();

export const SUPPLIER_RETURN_STATUSES = ["draft", "issued", "cancelled"] as const;
export type SupplierReturnStatus = (typeof SUPPLIER_RETURN_STATUSES)[number];
export const SUPPLIER_RETURN_REASONS = ["damaged", "expired", "excess", "wrong_item", "other"] as const;
export type SupplierReturnReason = (typeof SUPPLIER_RETURN_REASONS)[number];

export const supplierReturnCreateSchema = z
  .object({
    supplierId: uuid,
    /** With an order: its currency and rate apply, and a product can go back only as often as it was received on it. */
    purchaseOrderId: uuid.nullish(),
    warehouseId: uuid,
    reason: z.enum(SUPPLIER_RETURN_REASONS),
    notes: text(1000),
    /** Without an order. Empty = the supplier's currency and the workspace's saved rate. */
    currency: currency.nullish(),
    exchangeRate: exchangeRateSchema.nullish(),
    lines: z
      .array(
        z.object({
          productId: uuid,
          /** Required for products with expiry tracking. */
          batchId: uuid.nullish(),
          sourceBucket: z.enum(["available", "damaged"]),
          quantity: quantitySchema,
          unitCost: moneySchema,
          taxRate: taxRate.default("0"),
        }).strict()
      )
      .min(1, "required")
      .max(200, "too_many")
      .refine((v) => new Set(v.map((l) => `${l.productId}:${l.batchId ?? ""}:${l.sourceBucket}`)).size === v.length, "duplicate_line"),
    idempotencyKey: documentKeySchema,
  })
  .strict();

/** The database adds a suffix per stock bucket to this key. */
export const supplierReturnIssueSchema = z
  .object({ supplierReturnId: uuid, expectedUpdatedAt: isoTime, idempotencyKey: idempotencyKeySchema.refine((v) => v.length <= 90, "key_too_long") })
  .strict();
export const supplierReturnCancelSchema = z.object({ supplierReturnId: uuid, expectedUpdatedAt: isoTime }).strict();

const page = { page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1), pageSize: z.coerce.number().int().min(1).max(100).default(25).catch(25) };
const q = z.string().trim().max(120).optional().catch(undefined);
export const supplierFiltersSchema = z.object({ q, ...page });
export const purchaseOrderFiltersSchema = z.object({
  q,
  status: z.enum(PO_STATUSES).optional().catch(undefined),
  supplierId: uuid.optional().catch(undefined),
  ...page,
});
export const supplierReturnFiltersSchema = z.object({
  q,
  status: z.enum(SUPPLIER_RETURN_STATUSES).optional().catch(undefined),
  supplierId: uuid.optional().catch(undefined),
  purchaseOrderId: uuid.optional().catch(undefined),
  ...page,
});
export const receivingFiltersSchema = z.object({ q, ...page });
export const valuationFiltersSchema = z.object({ q, ...page });
export type SupplierSaveInput = z.input<typeof supplierSaveSchema>;
export type PurchaseOrderSaveInput = z.input<typeof purchaseOrderSaveSchema>;
export type GoodsReceiptInput = z.input<typeof goodsReceiptSchema>;
export type SupplierPaymentInput = z.input<typeof supplierPaymentSchema>;
export type SupplierReturnCreateInput = z.input<typeof supplierReturnCreateSchema>;
export type SupplierReturnIssueInput = z.input<typeof supplierReturnIssueSchema>;
export type SupplierReturnCancelInput = z.input<typeof supplierReturnCancelSchema>;
