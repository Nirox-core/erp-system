/**
 * Zod schemas for Phase 5A orders, POS, B2B billing, invoices and accounting exports.
 * Client-safe (forms validate with the same schema the server action re-runs). Money and
 * quantities are decimal strings; tax rates, totals and tenant ids are never accepted from the
 * client: the server computes tax with the TaxEngine and the database re-verifies it.
 */
import { z } from "zod";

import { idempotencyKeySchema, moneySchema, quantitySchema } from "@/lib/catalog/schemas";
import { ACCOUNTING_EXPORT_KINDS } from "@/lib/exports/kinds";
import { EWAY_MAX_DISTANCE_KM, TRANSPORT_DOC_NO, TRANSPORT_MODES, TRANSPORTER_ID, VEHICLE_NUMBER, VEHICLE_TYPES } from "@/lib/tax/eway-bill";
import { FY_SERIES } from "@/lib/tax/indian-fy";
import { TAX_CODE_PATTERN } from "@/lib/tax/rates";

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "packed",
  "shipped",
  "delivered",
  "cancelled",
  "return_rto",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_CHANNELS = [
  "amazon",
  "flipkart",
  "shopify",
  "woocommerce",
  "meesho",
  "ebay",
  "walmart",
  "noon",
  "sandbox_simulator",
  "offline_pos",
  "b2b_wholesale",
  "crm_direct",
  "manual",
] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];
/** Channels a user can create orders on directly (marketplaces are ingested, POS has checkout). */
export const MANUAL_ORDER_CHANNELS = ["manual", "b2b_wholesale", "crm_direct"] as const;

export const PAYMENT_TYPES = ["prepaid", "cod", "credit"] as const;
export const POS_PAYMENT_METHODS = ["cash", "upi", "card", "bank_transfer"] as const;
export const PAYMENT_METHODS = ["cash", "upi", "card", "bank_transfer", "cheque", "other"] as const;
export const CREDIT_TERMS = ["due_on_receipt", "net_7", "net_15", "net_30", "net_45", "net_60", "net_90"] as const;
export const DOCUMENT_TYPES = ["tax_invoice", "proforma", "delivery_challan"] as const;
export const DOCUMENT_SERIES = [
  "sales_order",
  "tax_invoice",
  "pos",
  "b2b",
  "proforma",
  "delivery_challan",
  "credit_note",
  "receipt",
  "quotation",
] as const;
export const TAX_ID_TYPES = ["gstin", "vat", "trn", "ein", "abn", "gst_hst", "other"] as const;

const uuid = z.guid();
const iso = z.string().datetime({ offset: true });
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "invalid_currency");
const regionCode = z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{1,10}$/, "invalid_region");
const countryCode = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "invalid_country");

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

const zero = /^0+(\.0+)?$/;

export const addressSchema = z
  .object({
    line1: optionalText(200),
    line2: optionalText(200),
    city: optionalText(100),
    region: optionalText(100),
    postalCode: optionalText(20),
    countryCode: nullable(countryCode),
  })
  .prefault({});

export const customerSchema = z
  .object({
    name: optionalText(200),
    phone: nullable(z.string().trim().regex(/^[0-9+() -]{3,24}$/, "invalid_phone")),
    email: nullable(z.string().trim().toLowerCase().email().max(254)),
    taxId: nullable(z.string().trim().toUpperCase().regex(/^[A-Z0-9 -]{2,32}$/, "invalid_tax_id")),
  })
  .prefault({});

/** Never required; one that is given still says something. */
export const taxReasonSchema = z.string().trim().min(3, "reason_too_short").max(300);
/** "Also save this GST on the item": opt-in, and only for roles that may edit items. */
const saveTaxCodeOnItem = z.boolean().default(false);

/** A document line as entered. Unit price is optional: the catalog price is used when omitted. */
export const documentLineSchema = z
  .object({
    productId: nullable(uuid),
    description: optionalText(300),
    quantity: quantitySchema,
    unitPrice: moneySchema.optional(),
    discount: moneySchema.optional(),
    hsnSac: nullable(z.string().trim().regex(/^[0-9]{2,8}$/, "invalid_hsn_sac")),
    uom: z.string().trim().toLowerCase().regex(/^[a-z]{1,10}$/).optional(),
    /** Tax override: another code from the tenant's table, never a rate. The reason is optional. */
    taxCode: nullable(z.string().trim().regex(TAX_CODE_PATTERN)),
    taxReason: nullable(taxReasonSchema),
    saveTaxCodeOnItem,
  })
  .superRefine((line, ctx) => {
    // A reason or "save on the item" without a chosen code would be lost silently.
    if (line.taxCode === null && (line.taxReason !== null || line.saveTaxCodeOnItem)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["taxCode"], message: "required" });
    }
    if (line.saveTaxCodeOnItem && !line.productId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["saveTaxCodeOnItem"], message: "needs_item" });
    }
    if (!line.productId && !line.description) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["description"], message: "required" });
    }
    if (!line.productId && line.unitPrice === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["unitPrice"], message: "required" });
    }
  });
export type DocumentLineInput = z.infer<typeof documentLineSchema>;

const lines = z.array(documentLineSchema).min(1).max(200);

export const orderCreateSchema = z
  .object({
    channel: z.enum(MANUAL_ORDER_CHANNELS),
    /** One of My stores and that website's order number; both or neither. */
    manualStoreId: nullable(uuid),
    storeOrderRef: nullable(z.string().trim().regex(/^[\x20-\x7E]{1,120}$/, "invalid_reference")),
    warehouseId: uuid,
    b2bAccountId: nullable(uuid),
    paymentType: z.enum(PAYMENT_TYPES).default("prepaid"),
    currency: currency.optional(),
    taxProfileId: nullable(uuid),
    placeOfSupply: nullable(regionCode),
    customer: customerSchema,
    billingAddress: addressSchema,
    shippingAddress: addressSchema,
    slaDueAt: nullable(iso),
    reverseCharge: z.boolean().default(false),
    notes: optionalText(2000),
    confirm: z.boolean().default(false),
    lines,
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    if ((v.manualStoreId === null) !== (v.storeOrderRef === null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [v.manualStoreId ? "storeOrderRef" : "manualStoreId"], message: "required" });
    }
    if (v.channel === "b2b_wholesale" && !v.b2bAccountId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["b2bAccountId"], message: "required" });
    }
    if (v.paymentType === "credit" && !v.b2bAccountId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["paymentType"], message: "credit_needs_account" });
    }
  });

/** Orders list and its CSV export. */
export const orderListFiltersSchema = z.object({
  status: z.enum(ORDER_STATUSES).optional(),
  channel: z.enum(ORDER_CHANNELS).optional(),
  /** A manual store, archived ones included. */
  store: uuid.optional(),
  paymentType: z.enum(PAYMENT_TYPES).optional(),
  /** `due_soon` = dispatch deadline inside 4 hours; `overdue` = deadline already passed. */
  sla: z.enum(["due_soon", "overdue"]).optional(),
  /** `check` = a line was charged the default rate and nobody has checked it. */
  tax: z.enum(["check"]).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type OrderListFilters = z.infer<typeof orderListFiltersSchema>;

/** Allowed transitions (mirrors app.rpc_order_transition; the database is the authority). */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["packed", "shipped", "cancelled"],
  packed: ["shipped", "cancelled"],
  shipped: ["delivered", "return_rto"],
  delivered: ["return_rto"],
  cancelled: [],
  return_rto: [],
};

export const orderTransitionSchema = z
  .object({
    orderId: uuid,
    toStatus: z.enum(["confirmed", "packed", "shipped", "delivered", "cancelled", "return_rto"]),
    /** Required: a stale tab gets `stale` instead of moving an order someone else changed. */
    expectedUpdatedAt: iso,
    reason: optionalText(300),
    returnCondition: nullable(z.enum(["resellable", "damaged"])),
    carrier: optionalText(80),
    trackingNumber: nullable(z.string().trim().regex(/^[\x20-\x7E]{1,80}$/, "invalid_tracking")),
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    if (v.toStatus === "cancelled" && !v.reason) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "required" });
    }
    if (v.toStatus === "return_rto" && !v.returnCondition) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["returnCondition"], message: "required" });
    }
  });

/** Changes the tax of one line of an order without an issued invoice. The rate comes from the tax profile. */
export const orderLineTaxSchema = z.object({
  orderId: uuid,
  lineNo: z.number().int().min(1).max(500),
  taxCode: z.string().trim().regex(TAX_CODE_PATTERN),
  reason: nullable(taxReasonSchema),
  saveTaxCodeOnItem,
  expectedUpdatedAt: iso,
  idempotencyKey: idempotencyKeySchema,
});

/** Adds, changes or removes one service line (transport by default) of an order without an issued invoice or a booked courier. */
export const orderTransportSchema = z
  .object({
    orderId: uuid,
    action: z.enum(["set", "remove"]),
    /** The service line to change or remove; empty adds one. */
    lineNo: z.number().int().min(1).max(500).nullable().default(null),
    /** Empty: the line's own item, or the workspace's default transport item for a new line. */
    productId: nullable(uuid),
    /** Charge for the whole line, tax-inclusive when the order's prices are. */
    amount: moneySchema.optional(),
    /** Left out = keep the saved tax; null = work it out again; a code = change it. */
    taxCode: z.string().trim().regex(TAX_CODE_PATTERN).nullable().optional(),
    reason: nullable(taxReasonSchema),
    saveTaxCodeOnItem,
    expectedUpdatedAt: iso,
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (v.action === "remove") {
      if (v.lineNo === null) issue("lineNo", "required");
      return;
    }
    if (v.amount === undefined) issue("amount", "required");
    if (!v.taxCode && (v.reason !== null || v.saveTaxCodeOnItem)) issue("taxCode", "required");
  });

/** Only the notes that were on screen are marked, so one added meanwhile stays on the list. */
export const orderTaxCheckedSchema = z.object({
  orderId: uuid,
  noteIds: z.array(uuid).min(1).max(500),
});

// ---------------------------------------------------------------------------
// POS
// ---------------------------------------------------------------------------
export const posPaymentSchema = z
  .object({
    method: z.enum(POS_PAYMENT_METHODS),
    amount: moneySchema,
    /** Cash only: what the customer handed over (change = tendered - amount). */
    tendered: moneySchema.optional(),
    reference: nullable(z.string().trim().regex(/^[\x20-\x7E]{1,80}$/, "invalid_reference")),
  })
  .superRefine((p, ctx) => {
    if (zero.test(p.amount)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["amount"], message: "zero" });
    if (p.tendered !== undefined && p.method !== "cash") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["tendered"], message: "cash_only" });
    }
  });

export const posCheckoutSchema = z
  .object({
    registerId: uuid,
    lines,
    payments: z.array(posPaymentSchema).min(1).max(10),
    customer: customerSchema,
    placeOfSupply: nullable(regionCode),
    notes: optionalText(500),
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    if (v.payments.filter((p) => p.method === "cash").length > 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["payments"], message: "one_cash_payment" });
    }
  });

export const posSessionOpenSchema = z.object({
  registerId: uuid,
  openingFloat: moneySchema.default("0"),
  idempotencyKey: idempotencyKeySchema,
});

export const posSessionCloseSchema = z.object({
  sessionId: uuid,
  countedCash: moneySchema,
  notes: optionalText(500),
  idempotencyKey: idempotencyKeySchema,
});

export const posRegisterCreateSchema = z.object({
  warehouseId: uuid,
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/),
  name: z.string().trim().min(2).max(80),
});

export const posRegisterUpdateSchema = z.object({
  registerId: uuid,
  name: z.string().trim().min(2).max(80),
  isActive: z.boolean(),
  expectedUpdatedAt: iso,
});

// ---------------------------------------------------------------------------
// Invoices, credit notes, payments
// ---------------------------------------------------------------------------
export const invoiceIssueSchema = z.object({
  orderId: uuid,
  documentType: z.enum(DOCUMENT_TYPES),
  dueDate: nullable(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "invalid_date")),
  /** Issue over the credit limit / hold. Admin / ops only, audited as invoice.credit_override. */
  overrideCredit: z.boolean().default(false),
  notes: optionalText(2000),
  idempotencyKey: idempotencyKeySchema,
});

export const invoiceVoidSchema = z.object({
  invoiceId: uuid,
  reason: z.string().trim().min(3).max(300),
  idempotencyKey: idempotencyKeySchema,
});

export const creditNoteSchema = z
  .object({
    invoiceId: uuid,
    lines: z.array(z.object({ invoiceItemId: uuid, quantity: quantitySchema })).min(1).max(200),
    reason: z.string().trim().min(3).max(300),
    restockCondition: nullable(z.enum(["resellable", "damaged"])),
    /** Pay the buyer back in cash from this register's open session (posted to its expected cash). */
    refundRegisterId: nullable(uuid),
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    const ids = new Set(v.lines.map((l) => l.invoiceItemId));
    if (ids.size !== v.lines.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lines"], message: "duplicate_line" });
    }
  });

export const paymentRecordSchema = z
  .object({
    invoiceId: uuid,
    method: z.enum(PAYMENT_METHODS),
    amount: moneySchema,
    reference: nullable(z.string().trim().regex(/^[\x20-\x7E]{1,80}$/, "invalid_reference")),
    idempotencyKey: idempotencyKeySchema,
  })
  .superRefine((v, ctx) => {
    if (zero.test(v.amount)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["amount"], message: "zero" });
  });

export const documentSeriesSchema = z.object({
  seriesKey: z.enum(DOCUMENT_SERIES),
  prefix: z.string().trim().regex(/^[A-Za-z0-9/_-]{1,16}$/, "invalid_prefix"),
  padding: z.coerce.number().int().min(1).max(12),
  /** The prefix the form was opened with. When another one is in use by now, the change is refused as `stale`. */
  expectedPrefix: z.string().max(16).optional(),
});

/** Prefixes for one Indian financial year, one entry per confirmed series (an unchanged prefix confirms it as it is). */
export const fiscalYearPrefixesSchema = z.object({
  fiscalYear: z.string().regex(/^FY \d{4}-\d{2}$/, "invalid_fiscal_year"),
  series: z
    .array(z.object({ seriesKey: z.enum(FY_SERIES), prefix: z.string().trim().regex(/^[A-Za-z0-9/_-]{1,16}$/, "invalid_prefix") }))
    .min(1, "series_required")
    .max(FY_SERIES.length)
    .superRefine((rows, ctx) => {
      rows.forEach((row, index) => {
        if (rows.findIndex((r) => r.seriesKey === row.seriesKey) !== index) ctx.addIssue({ code: "custom", path: [index, "seriesKey"], message: "duplicate" });
        if (rows.findIndex((r) => r.prefix === row.prefix) !== index) ctx.addIssue({ code: "custom", path: [index, "prefix"], message: "duplicate" });
      });
    }),
});

/** Vehicle and transporter ids are typed with spaces, hyphens and small letters: "mh 12 ab-1234" -> MH12AB1234. */
const compactId = (pattern: RegExp, message: string) =>
  z.preprocess(
    (v) => (typeof v === "string" ? v.replace(/[\s-]+/g, "").toUpperCase() || null : v ?? null),
    z.string().regex(pattern, message).nullable()
  );
const calendarDate = z.iso.date("invalid_date");
const seen = z.string().max(100).nullable();

/** Every transport field of one invoice or challan; a field left empty is cleared. */
export const ewayBillDetailsSchema = z
  .object({
    invoiceId: uuid,
    transportMode: nullable(z.enum(TRANSPORT_MODES)),
    distanceKm: nullable(z.coerce.number().int("invalid_distance").min(1, "invalid_distance").max(EWAY_MAX_DISTANCE_KM, "invalid_distance")),
    vehicleNumber: compactId(VEHICLE_NUMBER, "invalid_vehicle"),
    vehicleType: nullable(z.enum(VEHICLE_TYPES)),
    transporterId: compactId(TRANSPORTER_ID, "invalid_transporter"),
    transporterName: nullable(z.string().trim().min(1).max(100)),
    transporterDocNo: nullable(z.string().trim().regex(TRANSPORT_DOC_NO, "invalid_doc_no")),
    transporterDocDate: nullable(calendarDate),
    ewayBillNo: compactId(/^\d{12}$/, "invalid_eway_bill"),
    /** When NIC issued the number; empty = now, for a number that is new. */
    ewayBillGeneratedAt: nullable(iso),
    /** The details the form was opened with. When somebody saved others since, the save is refused as `stale`. */
    expected: z
      .object({
        transportMode: seen,
        distanceKm: z.number().nullable(),
        vehicleNumber: seen,
        vehicleType: seen,
        transporterId: seen,
        transporterName: seen,
        transporterDocNo: seen,
        transporterDocDate: seen,
        ewayBillNo: seen,
        ewayBillGeneratedAt: seen,
      })
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.ewayBillGeneratedAt && !v.ewayBillNo) ctx.addIssue({ code: "custom", path: ["ewayBillNo"], message: "eway_bill_required" });
  });

/** 1 base = rate quote (e.g. USD -> INR 83.1234). Up to 10 decimals, strictly positive. */
export const exchangeRateSchema = z
  .object({
    baseCurrency: currency,
    quoteCurrency: currency,
    rate: z
      .string()
      .trim()
      .regex(/^\d{1,7}(\.\d{1,10})?$/, "invalid_rate")
      .refine((v) => !zero.test(v), "zero"),
  })
  .refine((v) => v.baseCurrency !== v.quoteCurrency, { path: ["quoteCurrency"], message: "same_currency" });

// ---------------------------------------------------------------------------
// B2B accounts
// ---------------------------------------------------------------------------
const b2bFields = {
  name: z.string().trim().min(2).max(200),
  legalName: optionalText(200),
  taxId: nullable(z.string().trim().toUpperCase().regex(/^[A-Z0-9 -]{2,32}$/, "invalid_tax_id")),
  taxIdType: nullable(z.enum(TAX_ID_TYPES)),
  email: nullable(z.string().trim().toLowerCase().email().max(254)),
  phone: nullable(z.string().trim().regex(/^[0-9+() -]{5,24}$/, "invalid_phone")),
  billingAddress: addressSchema,
  shippingAddress: addressSchema,
  countryCode: nullable(countryCode),
  placeOfSupply: nullable(regionCode),
  currency: nullable(currency),
  creditLimit: nullable(moneySchema),
  creditTerms: z.enum(CREDIT_TERMS).default("due_on_receipt"),
  creditHold: z.boolean().default(false),
  wholesaleTier: nullable(z.string().trim().regex(/^[A-Za-z0-9 _-]{1,40}$/)),
  taxExempt: z.boolean().default(false),
  notes: optionalText(2000),
};

export const b2bAccountCreateSchema = z.object(b2bFields);
export const b2bAccountUpdateSchema = z.object({ accountId: uuid, expectedUpdatedAt: iso, ...b2bFields });
export const b2bAccountDeleteSchema = z.object({ accountId: uuid, expectedUpdatedAt: iso });

// ---------------------------------------------------------------------------
// Marketplace order jobs
// ---------------------------------------------------------------------------
export const orderSyncJobSchema = z.object({
  jobType: z.enum(["fulfillment_update", "invoice_fetch", "credit_note_fetch"]),
  orderId: uuid,
  idempotencyKey: idempotencyKeySchema,
});

export const channelFetchSchema = z.object({
  connectionId: uuid,
  jobType: z.enum(["order_fetch", "credit_note_fetch"]),
  idempotencyKey: idempotencyKeySchema,
});

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------
export const ACCOUNTING_FORMATS = ["generic", "tally", "zoho_books", "xero", "quickbooks"] as const;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "invalid_date");

export const dateRangeSchema = z
  .object({ from: date, to: date })
  .refine((v) => v.from <= v.to, { path: ["to"], message: "range_order" })
  .refine((v) => (Date.parse(`${v.to}T00:00:00Z`) - Date.parse(`${v.from}T00:00:00Z`)) / 86_400_000 <= 366, {
    path: ["to"],
    message: "range_too_long",
  });

export const accountingExportSchema = z
  .object({
    kind: z.enum(ACCOUNTING_EXPORT_KINDS),
    format: z.enum(ACCOUNTING_FORMATS).default("generic"),
    from: date,
    to: date,
  })
  .superRefine((v, ctx) => {
    const r = dateRangeSchema.safeParse({ from: v.from, to: v.to });
    if (!r.success) for (const issue of r.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  });

export const PDF_ZIP_MAX = 200;
export const pdfZipSchema = z
  .object({
    from: date,
    to: date,
    source: z.enum(["erp", "marketplace", "all"]).default("all"),
  })
  .superRefine((v, ctx) => {
    const r = dateRangeSchema.safeParse({ from: v.from, to: v.to });
    if (!r.success) for (const issue of r.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  });

export const documentRenderSchema = z.object({
  format: z.enum(["a4", "thermal"]).default("a4"),
});

export const orderDocumentSchema = z.object({
  kind: z.enum(["picklist", "packing_slip"]),
});
