/**
 * Pure quotation pricing: price-list quantity breaks, catalog fallback at the locked FX rate, and
 * line / overall discounts. Exact BigInt fixed-point only. The result feeds `priceDocument`
 * (TaxEngine), so a quotation and the invoice it becomes share one calculation. Node-testable.
 */
import {
  convert,
  currencyMinorUnits,
  divRound,
  FACTOR,
  formatUnits,
  lineGross,
  MoneyError,
  parseRate10,
  parseUnits,
  percentOf,
  roundToCurrency,
  sumUnits,
} from "../money/decimal.ts";

export type PriceTier = { minQty: string; unitPrice: string };
export type PriceSource = "price_list" | "catalog" | "override";

const ZERO = BigInt(0);

/** Highest quantity break the quantity reaches; null when the list has no tier for it. */
export function tierForQuantity(tiers: readonly PriceTier[], quantity: string): PriceTier | null {
  const qty = parseUnits(quantity);
  let best: PriceTier | null = null;
  let bestMin = -BigInt(1);
  for (const tier of tiers) {
    const min = parseUnits(tier.minQty);
    if (min <= qty && min > bestMin) {
      best = tier;
      bestMin = min;
    }
  }
  return best;
}

/** Base-currency amount -> document currency. `rate` is "1 document unit = rate base units". */
export function baseToDocument(amount: string, rate: string, currency: string): string {
  const decimals = currencyMinorUnits(currency);
  const scale = BigInt(10) ** BigInt(10);
  const step = BigInt(10) ** BigInt(4 - decimals);
  return formatUnits(divRound(parseUnits(amount) * scale, parseRate10(rate) * step) * step, decimals);
}

export type ResolvedPrice = {
  unitPrice: string;
  source: PriceSource;
  /** What the buyer would pay without an override (list tier or catalog); null when neither exists. */
  listUnitPrice: string | null;
};

/**
 * Buyer unit price: explicit override, else the price list's quantity break, else the catalog price
 * converted at the locked rate. Returns null when there is nothing to charge (the caller asks for a price).
 */
export function resolveUnitPrice(input: {
  quantity: string;
  override?: string;
  /** Tiers of the applicable list for this product, already in the document currency. */
  tiers: readonly PriceTier[];
  /** Catalog selling price in the tenant base currency. */
  catalogPrice: string | null;
  currency: string;
  rate: string;
}): ResolvedPrice | null {
  const tier = tierForQuantity(input.tiers, input.quantity);
  const decimals = currencyMinorUnits(input.currency);
  const standard: { price: string; source: PriceSource } | null = tier
    ? { price: formatUnits(roundToCurrency(parseUnits(tier.unitPrice), input.currency), decimals), source: "price_list" }
    : input.catalogPrice !== null
      ? { price: baseToDocument(input.catalogPrice, input.rate, input.currency), source: "catalog" }
      : null;
  if (input.override === undefined) {
    return standard && { unitPrice: standard.price, source: standard.source, listUnitPrice: standard.price };
  }
  const same = standard !== null && parseUnits(standard.price) === parseUnits(input.override);
  return {
    unitPrice: input.override,
    source: same && standard ? standard.source : "override",
    listUnitPrice: standard?.price ?? null,
  };
}

export type DiscountInput = { type: "percent" | "amount"; value: string };
export type DiscountLine = {
  quantity: string;
  unitPrice: string;
  discount?: DiscountInput;
  /** Transport: takes no part in the overall discount. */
  excluded?: boolean;
};

export class DiscountError extends Error {
  constructor() {
    super("discount exceeds the amount it applies to");
    this.name = "DiscountError";
  }
}

function discountUnits(gross: bigint, d: DiscountInput | undefined, currency: string): bigint {
  if (!d) return ZERO;
  const value = parseUnits(d.value);
  if (value < ZERO) throw new MoneyError("negative discount");
  const units = d.type === "percent" ? percentOf(gross, value, currencyMinorUnits(currency)) : value;
  if (units > gross || (d.type === "percent" && value > BigInt(100) * FACTOR)) throw new DiscountError();
  return units;
}

/**
 * Per-line discount amounts including each line's share of the overall discount. The shares are
 * apportioned by largest remainder, so they add up to the overall discount exactly and no line
 * goes below zero.
 */
export function applyDiscounts(lines: readonly DiscountLine[], overall: DiscountInput | undefined, currency: string): string[] {
  const decimals = currencyMinorUnits(currency);
  const gross = lines.map((l) => lineGross(parseUnits(l.quantity), parseUnits(l.unitPrice), decimals));
  const own = lines.map((l, i) => discountUnits(gross[i], l.discount, currency));
  const net = gross.map((g, i) => g - own[i]);
  // Transport is passed on as charged: the overall discount is worked out on, and spread over, the other lines.
  const base = net.map((n, i) => (lines[i].excluded ? ZERO : n));
  const totalNet = sumUnits(base);
  const total = discountUnits(totalNet, overall, currency);
  const step = BigInt(10) ** BigInt(4 - decimals);
  if (total % step !== ZERO) throw new MoneyError("discount has too many decimals");
  const shares = net.map(() => ZERO);
  if (total > ZERO) {
    const parts = base.map((n, i) => {
      const exact = total * n;
      const floor = (exact / totalNet / step) * step;
      shares[i] = floor;
      return { i, remainder: exact - floor * totalNet };
    });
    let left = total - sumUnits(shares);
    parts.sort((a, b) => (a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1));
    for (const p of parts) {
      if (left <= ZERO) break;
      if (shares[p.i] + step <= base[p.i]) {
        shares[p.i] += step;
        left -= step;
      }
    }
  }
  return own.map((o, i) => formatUnits(o + shares[i], decimals));
}

/** Document total in base currency at the locked rate (same rounding as the database). */
export function toBase(amount: string, rate: string, baseCurrency: string): string {
  const decimals = currencyMinorUnits(baseCurrency);
  return formatUnits(convert(parseUnits(amount), parseRate10(rate), decimals), decimals);
}
