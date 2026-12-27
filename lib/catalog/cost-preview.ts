/**
 * What the product form shows while someone is still typing: half-typed numbers never throw, they make the result unknown.
 * The arithmetic itself is cost-math.ts, the same the database does. Pure module: safe in client components and node:test.
 */
import { divRound, formatUnits, parseUnits } from "../money/decimal.ts";
import { componentsCost, costBreakdown, type CostBreakdown, type ExtraCostBasis } from "./cost-math.ts";

/** Same shape as moneySchema, so a number shown here is one the server accepts. */
const TYPED = /^\d{1,10}(\.\d{1,4})?$/;
const WHOLE = /^\d{1,4}(\.0{1,4})?$/;

/** The number as typed, or null when it is empty or not a number yet. */
export function typedAmount(value: string): string | null {
  const text = value.trim();
  return TYPED.test(text) ? text : null;
}

/** "8.0000" from the database -> "8", as a person would type it. */
export function plainAmount(value: string | null): string {
  return value === null ? "" : formatUnits(parseUnits(value));
}

export type ExtraCostDraft = { basis: ExtraCostBasis; value: string };

/** An empty line counts as nothing yet; a line that is not a number makes the total unknown. */
export function previewCost(base: string | null, extras: readonly ExtraCostDraft[]): CostBreakdown | null {
  const lines = extras.map((x) => ({ basis: x.basis, value: x.value.trim() === "" ? "0" : typedAmount(x.value) }));
  if (lines.some((x) => x.value === null)) return null;
  return costBreakdown(base, lines as { basis: ExtraCostBasis; value: string }[]);
}

export type RecipeCostLine = { cost: string | null; quantity: string };

/** Cost of one line of a Product: unit cost x quantity. */
export function recipeLineCost(line: RecipeCostLine): string | null {
  return WHOLE.test(line.quantity.trim()) ? componentsCost([{ cost: line.cost, quantity: line.quantity.trim() }]) : null;
}

/** All items of a Product together; null while one of them has no cost or no quantity. */
export function previewComponents(lines: readonly RecipeCostLine[]): string | null {
  if (lines.some((l) => !WHOLE.test(l.quantity.trim()))) return null;
  return componentsCost(lines.map((l) => ({ cost: l.cost, quantity: l.quantity.trim() })));
}

/** (selling - cost) / selling in percent with 2 decimals, as the catalog list shows it; null without a price or a cost. */
export function previewMargin(sellingPrice: string, cost: string | null): string | null {
  const price = typedAmount(sellingPrice);
  if (price === null || cost === null) return null;
  const sell = parseUnits(price);
  if (sell === BigInt(0)) return null;
  // Hundredths of a percent, then back to scale 4.
  return formatUnits(divRound((sell - parseUnits(cost)) * BigInt(10_000), sell) * BigInt(100), 2);
}
