/**
 * Exact mirror of app.quote_apply_margin for manager previews. The database decides what is stored
 * and enforced; this only lets an admin / operations manager see the effect before saving. Costs go
 * in, so never call it for (or send its output to) a sales_rep or viewer. Pure, node-testable.
 */
import { divRound, formatUnits, parseRate10, parseUnits } from "../money/decimal.ts";

export type MarginStatus = "ok" | "below_floor";

export type MarginLine = {
  /** Null for non-catalog lines (freight, services): no cost, left out of the margin. */
  productId: string | null;
  quantity: string;
  taxableValue: string;
  taxRate: string;
  costPrice: string | null;
  catalogPrice: string | null;
  service?: boolean;
};

export type MarginResult = {
  status: MarginStatus;
  marginPct: string | null;
  costTotal: string | null;
  lines: { costPrice: string | null; marginPct: string | null; belowFloor: boolean }[];
};

const ZERO = BigInt(0);
const pow = (n: number) => BigInt(10) ** BigInt(n);
const MIN_PCT = -BigInt(9999) * pow(4);

/** (revenue - cost) / revenue in %, 4 decimals; both operands at scale 14. */
function pct(revenue: bigint, cost: bigint): bigint {
  const v = divRound((revenue - cost) * pow(6), revenue);
  return v < MIN_PCT ? MIN_PCT : v;
}

export function evaluateMargin(input: {
  lines: readonly MarginLine[];
  rate: string;
  minMarginPct: string;
  pricesIncludeTax: boolean;
}): MarginResult {
  const rate = parseRate10(input.rate);
  const floor = parseUnits(input.minMarginPct);
  let revenue = ZERO;
  let cost = ZERO;
  let known = false;
  const lines = input.lines.map((l) => {
    const rev = parseUnits(l.taxableValue) * rate;
    if (l.productId === null) return { costPrice: null, marginPct: null, belowFloor: false };
    if (l.costPrice === null) {
      // The price of a service is agreed per bill; without a cost there is no margin to protect.
      if (l.service) return { costPrice: null, marginPct: null, belowFloor: false };
      // Unknown cost: anything under the catalog price needs a manager (tolerance 0.01, as in SQL).
      if (l.catalogPrice === null) return { costPrice: null, marginPct: null, belowFloor: true };
      const hundred = BigInt(100) * pow(4);
      const gross = rev * (input.pricesIncludeTax ? hundred + parseUnits(l.taxRate) : hundred);
      const catalog = parseUnits(l.catalogPrice) * parseUnits(l.quantity) * pow(12);
      return { costPrice: null, marginPct: null, belowFloor: gross < catalog - pow(18) };
    }
    const lineCost = parseUnits(l.costPrice) * parseUnits(l.quantity) * pow(6);
    known = true;
    revenue += rev;
    cost += lineCost;
    if (rev === ZERO) return { costPrice: l.costPrice, marginPct: null, belowFloor: lineCost > ZERO };
    const margin = pct(rev, lineCost);
    return { costPrice: l.costPrice, marginPct: formatUnits(margin, 4), belowFloor: margin < floor };
  });
  return {
    status: lines.some((l) => l.belowFloor) ? "below_floor" : "ok",
    marginPct: revenue > ZERO ? formatUnits(pct(revenue, cost), 4) : null,
    costTotal: known ? formatUnits(divRound(cost, pow(10)), 4) : null,
    lines,
  };
}
