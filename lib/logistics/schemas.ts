/**
 * Zod schemas for Phase 6 logistics. Client-safe: the same schema validates the form and, again, the
 * server action payload. Weights and dimensions are decimal strings in the user's unit and are
 * converted to kg / cm on the server.
 */
import { z } from "zod";

import { COURIERS } from "@/adapters/courier/registry";
import { COURIER_PROFILES, COURIER_PROVIDER_IDS, COURIER_REGIONS, NDR_ACTIONS, type CourierProviderId } from "@/adapters/courier/types";
import {
  batchFields,
  checkBatchIdentity,
  idempotencyKeySchema,
  measurementSchema,
  moneySchema,
  nonNegativeQuantitySchema,
  quantitySchema,
} from "@/lib/catalog/schemas";
import { DIMENSION_UNITS, WEIGHT_UNITS } from "@/lib/catalog/units";

import { ruleConditionsSchema } from "./rules";

/** Document operations store keys up to 100 characters. */
const key = idempotencyKeySchema.refine((v) => v.length <= 100, "key_too_long");
const uuid = z.guid();
const isoTime = z.string().datetime({ offset: true });
const printable = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/, "invalid_text");
const positive = measurementSchema.refine((v) => !/^0+(\.0+)?$/.test(v), "zero");
const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((v) => (v === "" || v === undefined ? null : v), schema.nullable()).prefault(null);

export const SHIPMENT_STATUSES = [
  "pending", "created", "pickup_scheduled", "picked_up", "in_transit", "out_for_delivery", "delivered", "ndr",
  "rto_in_transit", "rto_delivered", "rto_received", "lost", "cancelled", "failed",
] as const;
/** Recorded by admins and operations managers only: a return delivered back closes the RTO and puts stock in play. */
export const MANAGER_ONLY_STATUSES: ReadonlySet<string> = new Set(["rto_in_transit", "rto_delivered"]);
export const SIMULATOR_STATUSES = ["picked_up", "in_transit", "out_for_delivery", "delivered", "ndr", "rto_in_transit", "rto_delivered"] as const;
export const LABEL_FORMATS = ["thermal_4x6", "a4"] as const;

// --- courier connections ----------------------------------------------------
const volumetric = {
  volumetricDivisor: z.string().trim().regex(/^[1-9]\d{0,4}(\.\d{1,2})?$/, "invalid_decimal"),
  volumetricUnit: z.enum(["cm3_per_kg", "in3_per_lb"]),
};
const credentialsRecord = z.record(z.string().max(40), z.string().max(4096));

export const courierCreateSchema = z
  .object({
    provider: z.enum(COURIER_PROVIDER_IDS),
    region: z.enum(COURIER_REGIONS),
    profile: z.enum(COURIER_PROFILES),
    mode: z.enum(["live", "sandbox"]),
    displayName: optional(printable(80)),
    pickupWarehouseId: optional(uuid),
    volumetricDivisor: volumetric.volumetricDivisor.optional(),
    volumetricUnit: volumetric.volumetricUnit.optional(),
    credentials: credentialsRecord.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const def = COURIERS[v.provider];
    if (!def.regions.includes(v.region)) ctx.addIssue({ code: "custom", path: ["region"], message: "region_not_supported" });
    if (!def.profiles.includes(v.profile)) ctx.addIssue({ code: "custom", path: ["profile"], message: "profile_not_supported" });
    if (v.provider === "manual_transport" && v.mode === "sandbox") ctx.addIssue({ code: "custom", path: ["mode"], message: "mode_not_supported" });
  });
export const courierUpdateSchema = z
  .object({ connectionId: uuid, expectedUpdatedAt: isoTime, displayName: optional(printable(80)), pickupWarehouseId: optional(uuid), ...volumetric })
  .strict();
export const courierRotateSchema = z.object({ connectionId: uuid, expectedUpdatedAt: isoTime, credentials: credentialsRecord }).strict();
export const courierRefSchema = z.object({ connectionId: uuid, expectedUpdatedAt: isoTime }).strict();
export const courierTestSchema = z.object({ connectionId: uuid, idempotencyKey: key }).strict();

/** Exactly the carrier's fields: unknown keys are refused, values trimmed and length-checked. */
export function parseCourierCredentials(
  provider: CourierProviderId,
  input: Readonly<Record<string, string>>
): { ok: true; values: Record<string, string> } | { ok: false; fieldErrors: Record<string, string[]> } {
  const def = COURIERS[provider];
  const fieldErrors: Record<string, string[]> = {};
  const values: Record<string, string> = {};
  for (const name of Object.keys(input)) {
    if (!def.credentialFields.some((f) => f.key === name)) fieldErrors[name] = ["unknown_field"];
  }
  for (const f of def.credentialFields) {
    const value = (input[f.key] ?? "").trim();
    if (!value) fieldErrors[f.key] = ["required"];
    else if (value.length > f.maxLength || /[\u0000-\u001f\u007f]/.test(value)) fieldErrors[f.key] = ["invalid"];
    else values[f.key] = value;
  }
  return Object.keys(fieldErrors).length ? { ok: false, fieldErrors } : { ok: true, values };
}

// --- shipping rules -----------------------------------------------------------
export const shippingRuleSaveSchema = z
  .object({
    ruleId: optional(uuid),
    expectedUpdatedAt: isoTime.optional(),
    name: printable(80),
    priority: z.coerce.number().int().min(1).max(10_000),
    isActive: z.boolean().default(true),
    courierConnectionId: uuid,
    serviceCode: optional(z.string().regex(/^[a-z0-9_]{1,60}$/)),
    conditions: ruleConditionsSchema,
  })
  .strict()
  .refine((v) => !v.ruleId || !!v.expectedUpdatedAt, { path: ["expectedUpdatedAt"], message: "required" });
export const shippingRuleDeleteSchema = z.object({ ruleId: uuid, expectedUpdatedAt: isoTime }).strict();

// --- dispatch -------------------------------------------------------------------
export const boxSchema = z
  .object({
    weight: positive,
    length: positive,
    width: positive,
    height: positive,
    contents: z.array(z.object({ orderItemId: uuid, quantity: quantitySchema }).strict()).max(200).default([]),
  })
  .strict();
const boxes = {
  boxes: z.array(boxSchema).max(100).default([]),
  weightUnit: z.enum(WEIGHT_UNITS).default("kg"),
  dimensionUnit: z.enum(DIMENSION_UNITS).default("cm"),
};
export const rateShopSchema = z.object({ orderId: uuid, ...boxes, boxes: z.array(boxSchema).min(1).max(100) }).strict();

export const shipmentCreateSchema = z
  .object({
    orderId: uuid,
    ...boxes,
    labelFormat: z.enum(LABEL_FORMATS).default("thermal_4x6"),
    /** Both empty: the shipping rules choose. Ignored for marketplace-managed orders. */
    courierConnectionId: optional(uuid),
    serviceCode: optional(z.string().regex(/^[a-z0-9_]{1,60}$/)),
    /** Local transport (no courier API). */
    manual: optional(
      z
        .object({
          transporterName: printable(80),
          vehicleNumber: optional(z.string().trim().toUpperCase().regex(/^[A-Z0-9 -]{4,20}$/, "invalid_vehicle")),
          lrNumber: optional(z.string().trim().regex(/^[A-Za-z0-9/_.-]{1,40}$/, "invalid_lr")),
          freight: optional(moneySchema),
        })
        .strict()
    ),
    ewayBillNumber: optional(z.string().trim().regex(/^\d{12}$/, "invalid_eway_bill")),
    ewayBillValidUntil: optional(isoTime),
    idempotencyKey: key,
  })
  .strict()
  .refine((v) => (v.ewayBillNumber === null) === (v.ewayBillValidUntil === null), { path: ["ewayBillValidUntil"], message: "required" });

/** One parcel per order: weight from the catalog, size from `carton`. Rules choose the courier. */
export const bulkDispatchSchema = z
  .object({
    orderIds: z.array(uuid).min(1).max(50).refine((ids) => new Set(ids).size === ids.length, "duplicate"),
    carton: z.object({ length: positive, width: positive, height: positive, dimensionUnit: z.enum(DIMENSION_UNITS).default("cm") }).strict(),
    labelFormat: z.enum(LABEL_FORMATS).default("thermal_4x6"),
    /** Short enough for the per-order suffix. */
    idempotencyKey: idempotencyKeySchema.refine((v) => v.length <= 64, "key_too_long"),
  })
  .strict();

export const orderShippingModeSchema = z
  .object({ orderId: uuid, mode: z.enum(["self_ship", "marketplace_managed"]), expectedUpdatedAt: isoTime })
  .strict();
export const shipmentCancelSchema = z
  .object({ shipmentId: uuid, expectedUpdatedAt: isoTime, reason: printable(300), idempotencyKey: key })
  .strict();
export const trackingLinkRevokeSchema = z.object({ shipmentId: uuid }).strict();
const idList = (max: number) => z.array(uuid).min(1).max(max).refine((ids) => new Set(ids).size === ids.length, "duplicate");
export const pickupScheduleSchema = z.object({ shipmentIds: idList(100), pickupAt: isoTime, idempotencyKey: key }).strict();
export const manifestCreateSchema = z.object({ shipmentIds: idList(200), idempotencyKey: key }).strict();
export const manifestHandoverSchema = z.object({ manifestId: uuid, idempotencyKey: key }).strict();
export const shipmentSyncSchema = z.object({ shipmentId: uuid, kind: z.enum(["label", "tracking"]), idempotencyKey: key }).strict();
export const shipmentEventSchema = z
  .object({
    shipmentId: uuid,
    status: z.enum(SIMULATOR_STATUSES),
    location: optional(printable(120)),
    reasonCode: optional(z.string().regex(/^[a-z0-9_]{1,60}$/)),
    idempotencyKey: key,
  })
  .strict();

// --- NDR / RTO --------------------------------------------------------------------
export const ndrActionSchema = z
  .object({
    caseId: uuid,
    expectedUpdatedAt: isoTime,
    action: z.enum(NDR_ACTIONS),
    phone: optional(z.string().trim().regex(/^[0-9+() -]{6,24}$/, "invalid_phone")),
    addressLine: optional(printable(200)),
    note: optional(printable(300)),
    idempotencyKey: key,
  })
  .strict()
  .refine((v) => v.action !== "update_contact" || v.phone !== null || v.addressLine !== null, { path: ["phone"], message: "required" });

export const rtoReceiveSchema = z
  .object({
    awb: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$/, "invalid_awb"),
    items: z
      .array(
        z
          .object({
            orderItemId: uuid,
            /** Combo lines: grade one snapshot component (component units). Omit to grade whole sets. */
            componentId: optional(uuid),
            availableQty: nonNegativeQuantitySchema,
            damagedQty: nonNegativeQuantitySchema,
          })
          .strict()
      )
      .max(500)
      .refine(
        (items) => new Set(items.map((i) => `${i.orderItemId}:${i.componentId ?? ""}`)).size === items.length,
        "duplicate"
      )
      // A combo line is graded either per set or per component, never both in one receipt.
      .refine(
        (items) =>
          !items.some((a) => a.componentId === null && items.some((b) => b.orderItemId === a.orderItemId && b.componentId !== null)),
        "mixed_grading"
      ),
    /** Products with expiry tracking: the batch on each pack in hand. Must be batches the order shipped. */
    batches: z
      .array(
        z
          .object({ productId: uuid, bucket: z.enum(["available", "damaged"]), ...batchFields, quantity: quantitySchema })
          .strict()
          .superRefine(checkBatchIdentity)
      )
      .max(500)
      .default([]),
    /** Close the return although some units are missing (a reason is then required). */
    closeShort: z.boolean().default(false),
    reason: optional(printable(300)),
    creditNoteId: optional(uuid),
    idempotencyKey: key,
  })
  .strict()
  .refine((v) => !v.closeShort || v.reason !== null, { path: ["reason"], message: "required" });

// --- list filters (URL params) ------------------------------------------------------
const page = { page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1), pageSize: z.coerce.number().int().min(1).max(100).default(25).catch(25) };
export const shipmentFiltersSchema = z.object({
  ...page,
  status: z.enum(SHIPMENT_STATUSES).optional().catch(undefined),
  provider: z.string().regex(/^[a-z0-9_]{1,40}$/).optional().catch(undefined),
  q: z.string().trim().max(80).optional().catch(undefined),
  unmanifested: z.union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")]).optional().catch(undefined),
});
export const ndrFiltersSchema = z.object({
  ...page,
  status: z.enum(["open", "action_requested", "action_submitted", "resolved", "rto"]).optional().catch(undefined),
});
export const pageSchema = z.object(page);
export const awbSchema = rtoReceiveSchema.shape.awb;
