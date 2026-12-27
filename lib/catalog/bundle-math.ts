/**
 * Virtual bundle arithmetic on NUMERIC(14,4) decimal strings (BigInt, never floats). Mirrors the
 * database rule so previews match what app.bundle_available_by_warehouse returns:
 *   - sets buildable at one location = floor(min(component available / qty)); a negative or
 *     missing balance counts as 0; untracked components do not limit; no tracked component -> 0.
 *     Associated items (boxes, tape) never limit: callers pass selling items only.
 * Costs are in cost-math.ts.
 * Pure module: safe in client components, the sync worker and node:test.
 */
import { toScaled } from "../marketplace/decimal.ts";

const ZERO = BigInt(0);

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
