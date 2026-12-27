/**
 * What an item or Product costs in full, on NUMERIC(14,4) decimal strings (never floats). Mirrors app.extra_cost_total and
 * app.product_full_costs, so a preview in the form equals what the database saves:
 *   - a percentage is always worked out on the base (the purchase cost of an item, the sum of the components of a Product),
 *     never on top of another extra;
 *   - every line is rounded to 4 decimals on its own, so the breakdown adds up to the total.
 * Pure module: safe in client components and node:test.
 */
import { divRound, FACTOR, formatUnits, parseUnits } from "../money/decimal.ts";

export const EXTRA_COST_BASES = ["percent", "amount"] as const;
export type ExtraCostBasis = (typeof EXTRA_COST_BASES)[number];
export const EXTRA_COST_MAX_LINES = 20;
export const EXTRA_COST_MAX_PERCENT = 1000;

export type ExtraCostLine = { label: string; basis: ExtraCostBasis; value: string; sortOrder: number };
type ExtraCostInput = Pick<ExtraCostLine, "basis" | "value">;

export type CostBreakdown = {
  /** Purchase cost, or the sum of the components. */
  base: string;
  /** One amount per extra line, in the order given. */
  extras: string[];
  extraTotal: string;
  total: string;
};

const ZERO = BigInt(0);
const HUNDRED = BigInt(100);

/** null when the base is unknown: no cost is ever guessed. */
export function costBreakdown(base: string | null, extras: readonly ExtraCostInput[]): CostBreakdown | null {
  if (base === null) return null;
  const units = parseUnits(base);
  const amounts = extras.map((x) => (x.basis === "percent" ? divRound(units * parseUnits(x.value), HUNDRED * FACTOR) : parseUnits(x.value)));
  const extraTotal = amounts.reduce((sum, v) => sum + v, ZERO);
  return { base: formatUnits(units, 4), extras: amounts.map((v) => formatUnits(v, 4)), extraTotal: formatUnits(extraTotal, 4), total: formatUnits(units + extraTotal, 4) };
}

/** Sum of component full cost x quantity; null when there are no components or one of them has no cost. */
export function componentsCost(components: readonly { cost: string | null; quantity: string }[]): string | null {
  if (components.length === 0) return null;
  let total = ZERO;
  for (const c of components) {
    if (c.cost === null) return null;
    total += parseUnits(c.cost) * parseUnits(c.quantity);
  }
  return formatUnits(divRound(total, FACTOR), 4);
}
