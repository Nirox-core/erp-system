/**
 * What each task must return. The JSON Schema is sent to the vendor; the Zod schema is what we trust.
 * Vendor-side enforcement is best effort, so lengths, formats and cross-field rules live in Zod. Pure.
 */
import { z } from "zod";

import type { AiJsonSchema } from "../../adapters/ai/types.ts";

export type AiContract<T> = { name: string; schema: AiJsonSchema; parse: z.ZodType<T, z.ZodTypeDef, unknown> };

const S = { type: "string" };
const SN = { type: ["string", "null"] };
const obj = (properties: Record<string, unknown>): AiJsonSchema => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const arr = (items: unknown) => ({ type: "array", items });

/** Prose shown to people: no links, no markup. Text from product or customer names can try to smuggle either in. */
export const plainText = (max: number) =>
  z.string().trim().min(1).max(max).refine((v) => !/https?:|www\.|[<>]|\]\(/i.test(v), "markup");
const decimal = z.string().trim().transform((v) => v.replace(/,/g, "")).pipe(z.string().regex(/^\d{1,10}(\.\d{1,4})?$/));

export const CHART_TYPES = ["bar", "line", "area", "pie", "table"] as const;
export type AiChart = { type: (typeof CHART_TYPES)[number]; x: string | null; series: string[] };
export type CopilotPlan = { answerable: boolean; title: string; sql: string | null; reason: string | null; chart: AiChart };

export const copilotPlanContract: AiContract<CopilotPlan> = {
  name: "copilot_plan",
  schema: obj({
    answerable: { type: "boolean" }, title: S, sql: SN, reason: SN,
    chart: obj({ type: { type: "string", enum: [...CHART_TYPES] }, x: SN, series: arr(S) }),
  }),
  parse: z.object({
    answerable: z.boolean(), title: plainText(160), sql: z.string().max(4000).nullable(), reason: plainText(600).nullable().catch(null),
    chart: z.object({ type: z.enum(CHART_TYPES), x: z.string().max(63).nullable(), series: z.array(z.string().max(63)).max(6) }),
  }).refine((v) => !v.answerable || Boolean(v.sql?.trim()), "sql_missing"),
};

export const copilotExplainContract: AiContract<{ answer: string }> = {
  name: "copilot_answer", schema: obj({ answer: S }), parse: z.object({ answer: plainText(1500) }),
};

export const digestContract: AiContract<{ narrative: string }> = {
  name: "digest", schema: obj({ narrative: S }), parse: z.object({ narrative: plainText(2500) }),
};

export const forecastContract: AiContract<{ summary: string; items: { sku: string; explanation: string }[] }> = {
  name: "forecast_notes",
  schema: obj({ summary: S, items: arr(obj({ sku: S, explanation: S })) }),
  parse: z.object({ summary: plainText(1500), items: z.array(z.object({ sku: z.string().max(120), explanation: plainText(400) })).max(60) }),
};

export type ListingDraftOutput = { title: string; bullets: string[]; description: string; searchTerms: string[]; attributes: { key: string; value: string; confidence: "from_catalog" | "needs_review" }[] };
export const listingContract: AiContract<ListingDraftOutput> = {
  name: "listing_draft",
  schema: obj({
    title: S, bullets: arr(S), description: S, searchTerms: arr(S),
    attributes: arr(obj({ key: S, value: S, confidence: { type: "string", enum: ["from_catalog", "needs_review"] } })),
  }),
  parse: z.object({
    title: plainText(200), bullets: z.array(plainText(500)).max(8), description: plainText(4000), searchTerms: z.array(plainText(60)).max(20),
    attributes: z.array(z.object({ key: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_ ]{0,59}$/), value: plainText(200), confidence: z.enum(["from_catalog", "needs_review"]) })).max(30),
  }),
};

export type BillLine = { description: string; sku: string | null; hsn: string | null; quantity: string; unitPrice: string; taxRate: string | null };
export type BillExtraction = {
  isBill: boolean; supplierName: string | null; supplierTaxId: string | null; invoiceNumber: string | null; invoiceDate: string | null; currency: string | null;
  lines: BillLine[]; subtotal: string | null; taxTotal: string | null; grandTotal: string | null;
};
const maybe = (max: number) => z.string().trim().max(max).nullable().transform((v) => v || null);
const maybeDecimal = decimal.nullable().catch(null);
export const billContract: AiContract<BillExtraction> = {
  name: "supplier_bill",
  schema: obj({
    isBill: { type: "boolean" }, supplierName: SN, supplierTaxId: SN, invoiceNumber: SN, invoiceDate: SN, currency: SN,
    lines: arr(obj({ description: S, sku: SN, hsn: SN, quantity: S, unitPrice: S, taxRate: SN })), subtotal: SN, taxTotal: SN, grandTotal: SN,
  }),
  parse: z.object({
    isBill: z.boolean(), supplierName: maybe(160), supplierTaxId: maybe(40), invoiceNumber: maybe(80),
    invoiceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`))).nullable().catch(null),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).nullable().catch(null),
    lines: z.array(z.object({
      description: z.string().trim().min(1).max(300), sku: maybe(80), hsn: z.string().trim().regex(/^[0-9A-Za-z.]{2,12}$/).nullable().catch(null),
      quantity: decimal.refine((v) => /[1-9]/.test(v), "zero"), unitPrice: decimal,
      taxRate: decimal.refine((v) => Number(v) <= 100).nullable().catch(null),
    })).max(200),
    subtotal: maybeDecimal, taxTotal: maybeDecimal, grandTotal: maybeDecimal,
  }),
};

export const ALL_CONTRACTS = [copilotPlanContract, copilotExplainContract, digestContract, forecastContract, listingContract, billContract] as const;
