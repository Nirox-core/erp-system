/**
 * Shipping rules: priority-ordered tenant rules that pick a courier account / service. Pure.
 * Every condition that is set must match; a rule without conditions matches everything (catch-all).
 * Lower priority number wins; ties go to the older rule.
 */
import { z } from "zod";

import { parseUnits } from "../money/decimal.ts";

const decimal = z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, "invalid_decimal");
const upperList = (pattern: RegExp) => z.array(z.string().trim().toUpperCase().regex(pattern)).min(1).max(60);

export const ruleConditionsSchema = z
  .object({
    channels: z.array(z.string().regex(/^[a-z0-9_]{1,40}$/)).min(1).max(20).optional(),
    paymentTypes: z.array(z.enum(["prepaid", "cod", "credit"])).min(1).optional(),
    isB2b: z.boolean().optional(),
    /** Billable kg, both ends inclusive. */
    minWeightKg: decimal.optional(),
    maxWeightKg: decimal.optional(),
    /** Order total in the workspace base currency, both ends inclusive. */
    minOrderValue: decimal.optional(),
    maxOrderValue: decimal.optional(),
    countries: upperList(/^[A-Z]{2}$/).optional(),
    regions: upperList(/^[A-Z0-9 .-]{1,40}$/).optional(),
    postalPrefixes: upperList(/^[A-Z0-9 -]{1,10}$/).optional(),
  })
  .strict()
  .refine((c) => !c.minWeightKg || !c.maxWeightKg || parseUnits(c.minWeightKg) <= parseUnits(c.maxWeightKg), {
    message: "range_order",
    path: ["maxWeightKg"],
  })
  .refine((c) => !c.minOrderValue || !c.maxOrderValue || parseUnits(c.minOrderValue) <= parseUnits(c.maxOrderValue), {
    message: "range_order",
    path: ["maxOrderValue"],
  });
export type RuleConditions = z.infer<typeof ruleConditionsSchema>;

export type ShippingRule = {
  id: string;
  name: string;
  priority: number;
  isActive: boolean;
  createdAt: string;
  courierConnectionId: string;
  serviceCode: string | null;
  conditions: RuleConditions;
};

export type ShipmentFacts = {
  channel: string;
  paymentType: "prepaid" | "cod" | "credit";
  isB2b: boolean;
  /** Null when no base-currency value exists (missing FX rate): value conditions then never match. */
  orderValue: string | null;
  country: string | null;
  region: string | null;
  postalCode: string | null;
  /** Billable weight depends on the courier account's divisor, so it is resolved per rule. */
  billableWeightKg: (courierConnectionId: string) => string | null;
};

function inRange(value: string | null, min: string | undefined, max: string | undefined): boolean {
  if (min === undefined && max === undefined) return true;
  if (value === null) return false;
  const v = parseUnits(value);
  return (min === undefined || v >= parseUnits(min)) && (max === undefined || v <= parseUnits(max));
}

export function ruleMatches(rule: ShippingRule, facts: ShipmentFacts): boolean {
  const c = rule.conditions;
  const region = facts.region?.trim().toUpperCase() ?? null;
  const postal = facts.postalCode?.trim().toUpperCase() ?? null;
  return (
    (!c.channels || c.channels.includes(facts.channel)) &&
    (!c.paymentTypes || c.paymentTypes.includes(facts.paymentType)) &&
    (c.isB2b === undefined || c.isB2b === facts.isB2b) &&
    (!c.countries || (facts.country !== null && c.countries.includes(facts.country.toUpperCase()))) &&
    (!c.regions || (region !== null && c.regions.includes(region))) &&
    (!c.postalPrefixes || (postal !== null && c.postalPrefixes.some((p) => postal.startsWith(p)))) &&
    inRange(facts.orderValue, c.minOrderValue, c.maxOrderValue) &&
    inRange(c.minWeightKg || c.maxWeightKg ? facts.billableWeightKg(rule.courierConnectionId) : null, c.minWeightKg, c.maxWeightKg)
  );
}

/** Matching active rules, best first. The caller tries them in order until one is serviceable. */
export function matchingRules(rules: readonly ShippingRule[], facts: ShipmentFacts): ShippingRule[] {
  return rules
    .filter((r) => r.isActive && ruleMatches(r, facts))
    .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
