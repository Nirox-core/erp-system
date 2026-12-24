/** Phase 8 reconciliation forms and server actions. Client-safe. */
import { z } from "zod";

import { moneySchema } from "../catalog/schemas.ts";
import { documentKeySchema } from "../procurement/schemas.ts";
import { SANDBOX_SETTLEMENT_CHANNELS } from "./settlement-sandbox.ts";

export const SETTLEMENT_STATUSES = ["open", "disputed", "reconciled"] as const;
export const FREIGHT_STATUSES = ["quoted", "open", "disputed", "resolved"] as const;
export const COD_STATUSES = ["pending", "partial", "remitted"] as const;
export const FREIGHT_RESOLUTIONS = ["accepted", "credited", "rejected"] as const;

const uuid = z.guid();
const isoTime = z.string().datetime({ offset: true });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}, "invalid_date");
const signedMoney = z.string().trim().regex(/^-?\d{1,10}(\.\d{1,4})?$/, "invalid_decimal");
const weight = z.string().trim().regex(/^\d{1,6}(\.\d{1,4})?$/, "invalid_decimal");
const note = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);

const settlementHeader = {
  channel: z.string().regex(/^[a-z0-9_]{1,40}$/),
  settlementRef: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/:#-]{1,79}$/, "invalid_reference"),
  periodStart: day,
  periodEnd: day,
  idempotencyKey: documentKeySchema,
};
const periodOrder = (v: { periodStart: string; periodEnd: string }) => v.periodEnd >= v.periodStart;

/** The CSV text itself travels as FormData `file`; these are the statement header fields. */
export const settlementImportSchema = z
  .object({ ...settlementHeader, currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/), actualPayout: z.union([z.literal("").transform(() => null), signedMoney]).nullish() })
  .strict()
  .refine(periodOrder, { path: ["periodEnd"], message: "before_start" });
export const settlementSandboxSchema = z
  .object({ ...settlementHeader, channel: z.enum(SANDBOX_SETTLEMENT_CHANNELS) })
  .strict()
  .refine(periodOrder, { path: ["periodEnd"], message: "before_start" });
export const settlementReviewSchema = z
  .object({ settlementId: uuid, status: z.enum(SETTLEMENT_STATUSES), actualPayout: signedMoney.nullish(), note: note(500), expectedUpdatedAt: isoTime })
  .strict();

export const freightBillSchema = z
  .object({
    shipmentId: uuid,
    billedAmount: moneySchema.nullish(),
    billedWeightKg: weight.nullish(),
    billReference: note(80),
    codRemittedAmount: moneySchema.nullish(),
    codRemittedAt: day.nullish(),
    idempotencyKey: documentKeySchema,
  })
  .strict()
  .refine((v) => v.billedAmount || v.billedWeightKg || v.codRemittedAmount, { path: ["billedAmount"], message: "nothing_to_record" });
export const freightReviewSchema = z
  .object({
    reconciliationId: uuid,
    action: z.enum(["dispute", "resolve"]),
    resolution: z.enum(FREIGHT_RESOLUTIONS).nullish(),
    creditAmount: moneySchema.nullish(),
    note: note(300),
    expectedUpdatedAt: isoTime,
  })
  .strict()
  .refine((v) => v.action !== "dispute" || v.note, { path: ["note"], message: "required" })
  .refine((v) => v.action !== "resolve" || v.resolution, { path: ["resolution"], message: "required" })
  .refine((v) => (v.resolution === "credited") === Boolean(v.creditAmount), { path: ["creditAmount"], message: "credit_amount" });
export const csvImportKeySchema = z.object({ idempotencyKey: documentKeySchema }).strict();

const page = { page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1), pageSize: z.coerce.number().int().min(1).max(100).default(25).catch(25) };
export const settlementFiltersSchema = z.object({
  status: z.enum(SETTLEMENT_STATUSES).optional().catch(undefined),
  channel: z.string().regex(/^[a-z0-9_]{1,40}$/).optional().catch(undefined),
  ...page,
});
export const freightFiltersSchema = z.object({
  status: z.enum(FREIGHT_STATUSES).optional().catch(undefined),
  cod: z.enum(COD_STATUSES).optional().catch(undefined),
  q: z.string().trim().max(60).optional().catch(undefined),
  overchargedOnly: z.coerce.boolean().optional().catch(undefined),
  ...page,
});

export const riskSettingsSchema = z
  .object({
    enabled: z.boolean(),
    deadStockDays: z.number().int().min(7).max(730),
    overdueGraceDays: z.number().int().min(0).max(90),
    weightVariancePct: z.number().int().min(1).max(100),
    weightMinShipments: z.number().int().min(1).max(100),
    syncFailureThreshold: z.number().int().min(1).max(100),
  })
  .strict();
export type SettlementReviewInput = z.input<typeof settlementReviewSchema>;
export type FreightBillInput = z.input<typeof freightBillSchema>;
export type FreightReviewInput = z.input<typeof freightReviewSchema>;
export type RiskSettingsInput = z.input<typeof riskSettingsSchema>;
