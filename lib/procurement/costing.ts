/**
 * Purchase order, landed cost and valuation math (pure, exact BigInt). Mirrors app.rpc_po_save,
 * app.rpc_po_receive and app.inventory_valuation; Postgres is the source of truth and recomputes
 * everything, these helpers give the UI the same number before saving.
 */
import { currencyMinorUnits, divRound, FACTOR, formatUnits, lineGross, parseRate10, parseUnits, percentOf, sumUnits } from "../money/decimal.ts";

const ZERO = BigInt(0);
const RATE_FACTOR = BigInt(10) ** BigInt(10);

export type PoLineInput = { quantity: string; unitPrice: string; taxRate?: string };
export type PoTotals = {
  subtotal: string;
  taxTotal: string;
  shippingTotal: string;
  total: string;
  /** In the workspace base currency, scale 4, tax excluded, freight share included. */
  landedUnitCosts: string[];
  lines: { subtotal: string; tax: string; total: string }[];
};

export function purchaseOrderTotals(input: { currency: string; exchangeRate: string; shippingTotal?: string; lines: readonly PoLineInput[] }): PoTotals {
  const minor = currencyMinorUnits(input.currency);
  const rate = parseRate10(input.exchangeRate);
  const shipping = parseUnits(input.shippingTotal ?? "0");
  const quantities = input.lines.map((l) => parseUnits(l.quantity));
  const subtotals = input.lines.map((l, i) => lineGross(quantities[i], parseUnits(l.unitPrice), minor));
  const taxes = input.lines.map((l, i) => percentOf(subtotals[i], parseUnits(l.taxRate ?? "0"), minor));
  const subtotal = sumUnits(subtotals);
  const totalQty = sumUnits(quantities);
  // One rounding per line, at the end.
  const landed = subtotals.map((line, i) =>
    subtotal > ZERO
      ? divRound(line * (subtotal + shipping) * rate * FACTOR, RATE_FACTOR * subtotal * quantities[i])
      : divRound(shipping * rate * FACTOR, RATE_FACTOR * totalQty)
  );
  return {
    subtotal: formatUnits(subtotal, 4),
    taxTotal: formatUnits(sumUnits(taxes), 4),
    shippingTotal: formatUnits(shipping, 4),
    total: formatUnits(subtotal + sumUnits(taxes) + shipping, 4),
    landedUnitCosts: landed.map((v) => formatUnits(v, 4)),
    lines: subtotals.map((s, i) => ({ subtotal: formatUnits(s, 4), tax: formatUnits(taxes[i], 4), total: formatUnits(s + taxes[i], 4) })),
  };
}

/** ((on hand * cost) + (received * landed)) / (on hand + received). No stock or no known cost: the landed cost. */
export function weightedAverageCost(input: { onHand: string; currentCost: string | null; received: string; landedUnitCost: string }): string {
  const onHand = parseUnits(input.onHand);
  const received = parseUnits(input.received);
  const landed = parseUnits(input.landedUnitCost);
  if (onHand <= ZERO || input.currentCost === null) return formatUnits(landed, 4);
  return formatUnits(divRound(onHand * parseUnits(input.currentCost) + received * landed, onHand + received), 4);
}

/** Receipt layers oldest first. Stock on hand is made of the newest layers; the rest is opening stock. */
export function fifoValue(input: { onHand: string; layers: readonly { quantity: string; unitCost: string }[]; openingUnitCost: string | null }): string {
  let left = parseUnits(input.onHand);
  if (left <= ZERO) return "0.0000";
  let value = ZERO;
  for (let i = input.layers.length - 1; i >= 0 && left > ZERO; i -= 1) {
    const layer = parseUnits(input.layers[i].quantity);
    const used = layer < left ? layer : left;
    value += used * parseUnits(input.layers[i].unitCost);
    left -= used;
  }
  value += left * parseUnits(input.openingUnitCost ?? "0");
  return formatUnits(divRound(value, FACTOR), 4);
}

export function wacValue(onHand: string, unitCost: string | null): string {
  return formatUnits(divRound(parseUnits(onHand) * parseUnits(unitCost ?? "0"), FACTOR), 4);
}

export const AGING_BUCKETS = ["current", "d1_30", "d31_60", "d61_90", "d90_plus"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

/** Days past due (<= 0 or unknown = not due yet). */
export function agingBucket(daysOverdue: number | null): AgingBucket {
  if (daysOverdue === null || daysOverdue <= 0) return "current";
  if (daysOverdue <= 30) return "d1_30";
  if (daysOverdue <= 60) return "d31_60";
  return daysOverdue <= 90 ? "d61_90" : "d90_plus";
}

export type AgingTotals = Record<AgingBucket, string> & { total: string };

export function agingTotals(rows: readonly { daysOverdue: number | null; amount: string }[]): AgingTotals {
  const sums = new Map<AgingBucket, bigint>(AGING_BUCKETS.map((b) => [b, ZERO]));
  let total = ZERO;
  for (const row of rows) {
    const bucket = agingBucket(row.daysOverdue);
    const amount = parseUnits(row.amount);
    sums.set(bucket, (sums.get(bucket) ?? ZERO) + amount);
    total += amount;
  }
  const out = Object.fromEntries(AGING_BUCKETS.map((b) => [b, formatUnits(sums.get(b) ?? ZERO, 4)])) as Record<AgingBucket, string>;
  return { ...out, total: formatUnits(total, 4) };
}
