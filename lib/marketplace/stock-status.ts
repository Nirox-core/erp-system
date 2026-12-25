/**
 * What a site shows compared with the stock we have. Pure; app.store_stock (migration 029) is the SQL twin that filters the
 * catalog, and tests/integration/store-listings.test.mts checks that both agree.
 */
export type StoreStockStatus = "not_checked" | "out_of_stock" | "too_many" | "mismatch" | "low_stock" | "fewer" | "ok";

/** The statuses behind "Stock needs attention". "Fewer on website" may be on purpose and "Not checked" is only unknown. */
export const ATTENTION_STATUSES = ["out_of_stock", "too_many", "mismatch", "low_stock"] as const satisfies readonly StoreStockStatus[];

export function needsAttention(status: StoreStockStatus | null): boolean {
  return (ATTENTION_STATUSES as readonly (StoreStockStatus | null)[]).includes(status);
}

export function stockStatus(input: {
  /** Whole units we can sell now: on hand minus reserved, combos from their shared components. Null = nothing to count. */
  available: number | null;
  /** Live through sync: the quantity last sent. Otherwise the quantity someone read on the site. Null = unknown. */
  shown: number | null;
  /** Live through sync only: what computePushQuantity would send now. */
  expected: number | null;
  live: boolean;
  /** A reorder alert is open for the SKU. */
  lowStock: boolean;
}): StoreStockStatus {
  const { available, shown, expected, live, lowStock } = input;
  if (shown === null) return "not_checked";
  if (available !== null && available <= 0 && shown > 0) return "out_of_stock";
  if (available !== null && shown > available) return "too_many";
  if (live && expected !== null && shown !== expected) return "mismatch";
  if (lowStock) return "low_stock";
  if (!live && available !== null && shown < available) return "fewer";
  return "ok";
}
