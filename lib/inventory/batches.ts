/** Expiry rules shared by batch lists and tests. Pure: dates are plain YYYY-MM-DD days in the workspace's time zone. */
export type ExpiryStatus = "expired" | "expiring_soon" | "fresh";

const DAY_MS = 86_400_000;
const dayNumber = (day: string): number => {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(ms)) throw new Error(`Not a calendar day: ${day.slice(0, 20)}`);
  return Math.round(ms / DAY_MS);
};

/** A batch is good through its expiry date and expired the day after (same rule as app.stock_expired_qty). */
export function classifyExpiry(expiryDate: string, today: string, warningDays: number): { status: ExpiryStatus; daysLeft: number } {
  const daysLeft = dayNumber(expiryDate) - dayNumber(today);
  return { daysLeft, status: daysLeft < 0 ? "expired" : daysLeft <= warningDays ? "expiring_soon" : "fresh" };
}

type FefoBatch = { id: string; warehouseId: string; expiryDate: string; availableQty: string };

/**
 * Picking order per location: the batch rank 1 ships first. Expired and empty batches have no rank. Same order as the
 * allocation in SQL (expiry_date, then id).
 */
export function rankFefo(batches: readonly FefoBatch[], today: string): Map<string, number> {
  const ranks = new Map<string, number>();
  const next = new Map<string, number>();
  const sellable = batches.filter((b) => b.expiryDate >= today && /[1-9]/.test(b.availableQty) && !b.availableQty.startsWith("-"));
  sellable.sort((a, b) => (a.expiryDate === b.expiryDate ? (a.id < b.id ? -1 : 1) : a.expiryDate < b.expiryDate ? -1 : 1));
  for (const b of sellable) {
    const rank = (next.get(b.warehouseId) ?? 0) + 1;
    next.set(b.warehouseId, rank);
    ranks.set(b.id, rank);
  }
  return ranks;
}
