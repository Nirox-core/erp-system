/**
 * Virtual bundle arithmetic on NUMERIC(14,4) decimal strings (BigInt, never floats). Mirrors the
 * database rules so previews match what app.bundle_available_by_warehouse and
 * app.bundle_component_costs return:
 *   - sets buildable at one location = floor(min(component available / qty)); a negative or
 *     missing balance counts as 0; untracked components do not limit; no tracked component -> 0;
 *   - derived cost = sum(component cost x qty), unknown (null) when any component has no cost;
 *     an explicit bundle cost_price always wins.
 * Pure module: safe in client components, the sync worker and node:test.
 */
import { toScaled } from "../marketplace/decimal.ts";

const ZERO = BigInt(0);
const SCALE = BigInt(10_000);

export type BundleComponentStock = { perBundle: string; available: string | null; tracked: boolean };

/**
 * Whole sets buildable from one location's component balances; null when the recipe has no
 * tracked component with a positive quantity (callers that need a number treat it as 0).
 */
export function bundleSetsBuildable(components: readonly BundleComponentStock[]): bigint | null {
  let sets: bigint | null = null;
  for (const c of components) {
    if (!c.tracked) continue;
    const per = toScaled(c.perBundle);
    if (per <= ZERO) continue;
    const avail = c.available === null ? ZERO : toScaled(c.available);
    const n = avail <= ZERO ? ZERO : avail / per;
    sets = sets === null || n < sets ? n : sets;
  }
  return sets;
}

/** Sum of per-location buildable sets (never pools stock across locations). */
export function bundleSetsAcrossWarehouses(byWarehouse: readonly (readonly BundleComponentStock[])[]): bigint {
  return byWarehouse.reduce((acc, comps) => acc + (bundleSetsBuildable(comps) ?? ZERO), ZERO);
}

function formatScaled(v: bigint): string {
  const neg = v < ZERO;
  const abs = neg ? -v : v;
  const whole = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(4, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/**
 * Bundle cost for margin math: the explicit cost when set, else sum(component cost x qty)
 * rounded to 4 dp; null when the recipe is empty or any component cost is unknown.
 */
export function derivedBundleCost(
  explicitCost: string | null,
  components: readonly { cost: string | null; quantity: string }[]
): string | null {
  if (explicitCost !== null) return formatScaled(toScaled(explicitCost));
  if (components.length === 0) return null;
  let total = ZERO;
  for (const c of components) {
    if (c.cost === null) return null;
    // scale 4 x scale 4 = scale 8; round half up back to scale 4 (same as SQL round(x, 4)).
    const product = toScaled(c.cost) * toScaled(c.quantity);
    const half = product >= ZERO ? SCALE / BigInt(2) : -(SCALE / BigInt(2));
    total += (product + half) / SCALE;
  }
  return formatScaled(total);
}
