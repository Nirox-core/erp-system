/** Combined pick lists and the packing scan. Client-safe; tenant and role are never inputs. */
import { z } from "zod";

import { idempotencyKeySchema, quantitySchema } from "../catalog/schemas.ts";
import { PICK_LIST_STATUSES } from "./pick-list-core.ts";

export const PICK_LIST_MAX_ORDERS = 100;
export const PACKING_MAX_SCANS = 1000;

const uuid = z.guid();
const key = idempotencyKeySchema.refine((v) => v.length <= 100, "key_too_long");

export const pickListCreateSchema = z
  .object({ warehouseId: uuid, orderIds: z.array(uuid).min(1, "required").max(PICK_LIST_MAX_ORDERS, "too_many"), idempotencyKey: key })
  .strict();
export const pickListCloseSchema = z.object({ pickListId: uuid, status: z.enum(["completed", "cancelled"]) }).strict();
export const pickListFiltersSchema = z.object({
  status: z.enum(PICK_LIST_STATUSES).optional(),
  warehouseId: uuid.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

/** What a scanner or a person types: an id, an order number, a store's or a marketplace's order number. */
export const packingLookupSchema = z.string().trim().min(1, "required").max(120, "too_long").regex(/^[\x20-\x7E]+$/, "invalid_reference");
export const packingCompleteSchema = z
  .object({
    orderId: uuid,
    expectedUpdatedAt: z.string().datetime({ offset: true }),
    scans: z.array(z.object({ productId: uuid, batchId: uuid.nullish().transform((v) => v ?? null), scannedQty: quantitySchema }).strict()).max(PACKING_MAX_SCANS, "too_many"),
    /** The packer checked the lines that have no catalog product (`manualItems`). */
    manualItemsChecked: z.boolean().default(false),
    idempotencyKey: key,
  })
  .strict();
