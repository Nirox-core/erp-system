/**
 * Zod schemas for Phase 5B CRM, price lists and quotations. Client-safe: forms validate with the
 * schema the server action re-runs. Cost, margin, tax rates, totals, quote numbers, links and tenant
 * ids are never accepted from the client (unknown keys are stripped).
 */
import { z } from "zod";

import { idempotencyKeySchema, moneySchema, quantitySchema } from "@/lib/catalog/schemas";
import { addressSchema, customerSchema, documentLineSchema } from "@/lib/orders/schemas";

export const LEAD_STATUSES = ["new", "contacted", "qualified", "unqualified", "converted", "lost"] as const;
export const DEAL_STAGES = ["qualification", "proposal", "negotiation", "won", "lost"] as const;
export const ACTIVITY_TYPES = ["call", "email", "meeting", "whatsapp", "note", "task"] as const;
export const QUOTE_STATUSES = [
  "draft",
  "pending_margin_approval",
  "approved",
  "sent",
  "revision_requested",
  "accepted",
  "converted",
  "cancelled",
] as const;
export const QUOTE_CONVERT_TARGETS = ["sales_order", "proforma", "delivery_challan", "tax_invoice"] as const;
export const QUOTE_TRANSITIONS = ["submit_margin", "accept", "cancel", "release_stock", "revoke_link", "delete"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export type DealStage = (typeof DEAL_STAGES)[number];
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];
export type QuoteConvertTarget = (typeof QUOTE_CONVERT_TARGETS)[number];
export type QuoteTransition = (typeof QUOTE_TRANSITIONS)[number];

const uuid = z.guid();
const iso = z.string().datetime({ offset: true });
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "invalid_date")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, "invalid_date");
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "invalid_currency");
const nullable = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === "" || v === undefined ? null : v), schema.nullable()).prefault(null);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));
const percentSchema = z
  .string()
  .trim()
  .regex(/^\d{1,3}(\.\d{1,4})?$/, "invalid_percent")
  .refine((v) => /^(\d{1,2}(\.\d+)?|100(\.0+)?)$/.test(v), "percent_range");

/** Id of an existing record plus the version the form loaded; both or neither. */
const versioned = { id: uuid.optional(), expectedUpdatedAt: iso.optional() };
function requireVersion(v: { id?: string; expectedUpdatedAt?: string }, ctx: z.RefinementCtx): void {
  if (v.id && !v.expectedUpdatedAt) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["expectedUpdatedAt"], message: "required" });
  }
}
export const recordRefSchema = z.object({ id: uuid, expectedUpdatedAt: iso });

// ---------------------------------------------------------------------------
// CRM records
// ---------------------------------------------------------------------------
export const leadSaveSchema = z
  .object({
    ...versioned,
    title: z.string().trim().min(1).max(200),
    companyName: optionalText(200),
    status: z.enum(LEAD_STATUSES).default("new"),
    source: optionalText(80),
    notes: optionalText(4000),
    b2bAccountId: nullable(uuid),
    priceListId: nullable(uuid),
    /** Ignored for sales reps (always themselves). */
    assignedUserId: nullable(uuid),
  })
  .superRefine(requireVersion);

export const contactSaveSchema = z
  .object({
    ...versioned,
    leadId: nullable(uuid),
    b2bAccountId: nullable(uuid),
    fullName: z.string().trim().min(1).max(200),
    email: nullable(z.string().trim().toLowerCase().email().max(254)),
    phone: nullable(z.string().trim().regex(/^[0-9+() -]{3,24}$/, "invalid_phone")),
    jobTitle: optionalText(120),
    isPrimary: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    requireVersion(v, ctx);
    if (!v.leadId && !v.b2bAccountId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["leadId"], message: "link_required" });
  });

export const dealSaveSchema = z
  .object({
    ...versioned,
    leadId: nullable(uuid),
    b2bAccountId: nullable(uuid),
    name: z.string().trim().min(1).max(200),
    stage: z.enum(DEAL_STAGES).default("qualification"),
    amount: nullable(moneySchema),
    currency: currency.optional(),
    expectedCloseDate: nullable(date),
    notes: optionalText(4000),
    lostReason: optionalText(300),
    assignedUserId: nullable(uuid),
  })
  .superRefine((v, ctx) => {
    requireVersion(v, ctx);
    if (v.stage === "lost" && !v.lostReason) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lostReason"], message: "required" });
  });

export const dealStageSchema = recordRefSchema
  .extend({ stage: z.enum(DEAL_STAGES), lostReason: optionalText(300) })
  .superRefine((v, ctx) => {
    if (v.stage === "lost" && !v.lostReason) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lostReason"], message: "required" });
  });

export const activitySaveSchema = z
  .object({
    ...versioned,
    activityType: z.enum(ACTIVITY_TYPES),
    subject: optionalText(200),
    notes: optionalText(4000),
    dueAt: nullable(iso),
    completed: z.boolean().default(false),
    leadId: nullable(uuid),
    dealId: nullable(uuid),
    b2bAccountId: nullable(uuid),
    quotationId: nullable(uuid),
  })
  .superRefine((v, ctx) => {
    requireVersion(v, ctx);
    if (!v.subject && !v.notes) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["subject"], message: "required" });
  });

/** Price list + owner of a B2B account (kept apart from the 5A account form on purpose). */
export const b2bCrmAssignSchema = z.object({
  accountId: uuid,
  expectedUpdatedAt: iso,
  priceListId: nullable(uuid),
  assignedUserId: nullable(uuid),
});

// ---------------------------------------------------------------------------
// Price lists
// ---------------------------------------------------------------------------
export const PRICE_LIST_MAX_ITEMS = 5000;
export const priceListItemSchema = z.object({
  productId: uuid,
  minQty: quantitySchema.default("1"),
  unitPrice: moneySchema,
});

const canonical = (v: string) => v.replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

export const priceListSaveSchema = z
  .object({
    ...versioned,
    name: z.string().trim().min(2).max(120),
    description: optionalText(500),
    /** Fixed after creation: prices are amounts in this currency. */
    currency,
    isDefault: z.boolean().default(false),
    isActive: z.boolean().default(true),
    /** Full replacement of the tiers; omit to keep them. */
    items: z.array(priceListItemSchema).max(PRICE_LIST_MAX_ITEMS).optional(),
  })
  .superRefine((v, ctx) => {
    requireVersion(v, ctx);
    if (v.isDefault && !v.isActive) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["isDefault"], message: "default_active" });
    const seen = new Set<string>();
    v.items?.forEach((item, i) => {
      const key = `${item.productId}:${canonical(item.minQty)}`;
      if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["items", i, "minQty"], message: "duplicate_tier" });
      seen.add(key);
    });
  });

// ---------------------------------------------------------------------------
// Quotations
// ---------------------------------------------------------------------------
export const discountSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("percent"), value: percentSchema }),
  z.object({ type: z.literal("amount"), value: moneySchema }),
]);

/** Unit price omitted = price list tier or catalog price; given = buyer unit price override. */
export const quoteLineSchema = z.intersection(
  documentLineSchema,
  z.object({ lineDiscount: discountSchema.optional() })
);

const quoteFields = {
  dealId: nullable(uuid),
  leadId: nullable(uuid),
  contactId: nullable(uuid),
  b2bAccountId: nullable(uuid),
  /** Explicit list; null = the buyer's assigned list, then the workspace default. */
  priceListId: nullable(uuid),
  warehouseId: nullable(uuid),
  assignedUserId: nullable(uuid),
  currency: currency.optional(),
  taxProfileId: nullable(uuid),
  placeOfSupply: nullable(z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{1,10}$/, "invalid_region")),
  reverseCharge: z.boolean().default(false),
  buyer: customerSchema,
  billingAddress: addressSchema,
  shippingAddress: addressSchema,
  discount: discountSchema.optional(),
  expiresAt: nullable(iso),
  buyerNotes: optionalText(2000),
  internalNotes: optionalText(4000),
  terms: optionalText(4000),
  showImages: z.boolean().default(false),
  showMrp: z.boolean().default(true),
  reserveOnAccept: z.boolean().optional(),
  lines: z.array(quoteLineSchema).min(1).max(200),
};

export const quotePreviewSchema = z.object({
  ...quoteFields,
  /** The saved quotation being edited: a sales rep may keep the tax overrides already on it. */
  quotationId: uuid.optional(),
});
export const quoteSaveSchema = z
  .object({
    ...quoteFields,
    quotationId: uuid.optional(),
    expectedUpdatedAt: iso.optional(),
    /** Opens v(n+1) of a quote the buyer has already seen. */
    revise: z.boolean().default(false),
    changeSummary: optionalText(500),
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    if (v.quotationId && !v.expectedUpdatedAt) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["expectedUpdatedAt"], message: "required" });
    }
    if (!v.quotationId && v.revise) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["revise"], message: "new_quote" });
    if (!v.buyer.name && !v.b2bAccountId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["buyer", "name"], message: "required" });
  });
export type QuoteDraftInput = z.output<typeof quotePreviewSchema>;

const quoteRef = { quotationId: uuid, expectedUpdatedAt: iso };
export const quoteTransitionSchema = z.object({
  ...quoteRef,
  action: z.enum(QUOTE_TRANSITIONS),
  /** For `accept`: who confirmed on the buyer's side. */
  note: optionalText(120),
});
export const quoteMarginDecisionSchema = z
  .object({ ...quoteRef, approve: z.boolean(), note: optionalText(500) })
  .superRefine((v, ctx) => {
    if (!v.approve && !v.note) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["note"], message: "required" });
  });
export const quoteSendSchema = z.object({ ...quoteRef, expiresAt: nullable(iso) });
export const quoteConvertSchema = z.object({
  ...quoteRef,
  target: z.enum(QUOTE_CONVERT_TARGETS),
  warehouseId: nullable(uuid),
  dueDate: nullable(date),
  overrideCredit: z.boolean().default(false),
  notes: optionalText(2000),
  idempotencyKey: idempotencyKeySchema,
});
export const quoteSimulateSchema = z.object({
  quotationId: uuid,
  action: z.enum(["accept", "request_changes"]),
  message: optionalText(2000),
});
export const quoteSettingsSchema = z.object({
  expectedUpdatedAt: iso.optional(),
  minMarginPct: percentSchema.refine((v) => /^(\d|[1-8]\d|9[0-4])(\.\d+)?$|^95(\.0+)?$/.test(v), "margin_range"),
  validityDays: z.coerce.number().int().min(1).max(365),
  reserveOnAccept: z.boolean().default(false),
  defaultTerms: optionalText(4000),
});

// ---------------------------------------------------------------------------
// Public link (anonymous buyer)
// ---------------------------------------------------------------------------
export const publicQuoteResponseSchema = z
  .object({
    tenantSlug: z.string().max(63),
    token: z.string().max(64),
    action: z.enum(["accept", "request_changes"]),
    name: z.string().trim().min(1).max(120),
    message: optionalText(2000),
  })
  .superRefine((v, ctx) => {
    if (v.action === "request_changes" && !v.message) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["message"], message: "required" });
    }
  });
