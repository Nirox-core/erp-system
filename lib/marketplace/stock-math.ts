/**
 * Channel stock quantity: sellable units across the connection's source warehouses, minus the
 * buffer, capped by the max listing quantity, never negative. Integer/BigInt only.
 */
import { bundleSetsBuildable } from "../catalog/bundle-math.ts";
import { floorUnits, toScaled } from "./decimal.ts";

export type StockSnapshot =
  | { kind: "simple"; available: string }
  | { kind: "untracked" }
  | {
      kind: "bundle";
      components: { perBundle: string; available: string; tracked: boolean }[];
      /**
       * Virtual sets across the source warehouses: sum over warehouses of floor(min(component
       * available / qty)) (app.bundle_available_qty). Preferred over the pooled component totals,
       * which would overstate sets whose components sit in different warehouses.
       */
      buildable?: string;
    };

/** Matches the CHECK limits on buffer_stock / max_listing_qty. */
export const MAX_CHANNEL_QTY = 1_000_000;

/**
 * Returns the quantity to push, or null when the listing has no stock to manage (a service /
 * untracked SKU with no cap, or a bundle without tracked components).
 */
export function computePushQuantity(
  stock: StockSnapshot,
  bufferStock: number,
  maxListingQty: number | null
): number | null {
  if (!Number.isInteger(bufferStock) || bufferStock < 0 || bufferStock > MAX_CHANNEL_QTY) {
    throw new RangeError("bufferStock must be an integer between 0 and 1,000,000");
  }
  if (maxListingQty !== null && (!Number.isInteger(maxListingQty) || maxListingQty < 1 || maxListingQty > MAX_CHANNEL_QTY)) {
    throw new RangeError("maxListingQty must be an integer between 1 and 1,000,000");
  }

  let units: bigint | null;
  if (stock.kind === "untracked") {
    units = null;
  } else if (stock.kind === "simple") {
    units = floorUnits(toScaled(stock.available));
  } else {
    units = bundleSetsBuildable(stock.components);
    if (units !== null && stock.buildable !== undefined) {
      const perWarehouse = floorUnits(toScaled(stock.buildable));
      units = perWarehouse < BigInt(0) ? BigInt(0) : perWarehouse;
    }
  }

  if (units === null) {
    // Nothing to count: only an explicit cap gives a meaningful quantity.
    return maxListingQty;
  }
  let qty = units - BigInt(bufferStock);
  if (qty < BigInt(0)) qty = BigInt(0);
  const cap = BigInt(maxListingQty ?? MAX_CHANNEL_QTY);
  if (qty > cap) qty = cap;
  return Number(qty);
}
