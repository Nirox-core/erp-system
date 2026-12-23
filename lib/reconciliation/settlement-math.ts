/** Settlement arithmetic (pure, exact). Mirrors app.rpc_settlement_import, which recomputes everything. */
import { currencyMinorUnits, formatUnits, parseUnits, percentOf } from "../money/decimal.ts";

export const SETTLEMENT_LINE_TYPES = ["sale", "return", "rto", "adjustment"] as const;
export type SettlementLineType = (typeof SETTLEMENT_LINE_TYPES)[number];

/** Deductions are positive amounts; otherAdjustment is signed (+ reimbursement, - penalty). */
export type SettlementLine = {
  lineType: SettlementLineType;
  externalOrderId: string | null;
  grossAmount: string;
  commission: string;
  platformFee: string;
  shippingCharge: string;
  returnDeduction: string;
  taxWithheld: string;
  otherAdjustment: string;
  expectedCommission: string | null;
};

const ZERO = BigInt(0);

export function settlementLineNet(l: SettlementLine): bigint {
  return (
    parseUnits(l.grossAmount) - parseUnits(l.commission) - parseUnits(l.platformFee) - parseUnits(l.shippingCharge) -
    parseUnits(l.returnDeduction) - parseUnits(l.taxWithheld) + parseUnits(l.otherAdjustment)
  );
}

export type SettlementTotals = {
  grossSales: string;
  commission: string;
  platformFees: string;
  shippingCharges: string;
  returnDeductions: string;
  taxWithheld: string;
  otherAdjustments: string;
  expectedPayout: string;
  actualPayout: string | null;
  /** actual - expected; negative = the marketplace paid less than its own statement adds up to. */
  payoutVariance: string | null;
  /** charged - agreed commission, over the lines that carry an agreed amount. */
  commissionVariance: string;
};

export function settlementTotals(lines: readonly SettlementLine[], actualPayout: string | null): SettlementTotals {
  const sum = (pick: (l: SettlementLine) => string) => lines.reduce((acc, l) => acc + parseUnits(pick(l)), ZERO);
  const expected = lines.reduce((acc, l) => acc + settlementLineNet(l), ZERO);
  const commissionVariance = lines.reduce(
    (acc, l) => (l.expectedCommission === null ? acc : acc + parseUnits(l.commission) - parseUnits(l.expectedCommission)),
    ZERO
  );
  const f = (v: bigint) => formatUnits(v, 4);
  return {
    grossSales: f(sum((l) => l.grossAmount)),
    commission: f(sum((l) => l.commission)),
    platformFees: f(sum((l) => l.platformFee)),
    shippingCharges: f(sum((l) => l.shippingCharge)),
    returnDeductions: f(sum((l) => l.returnDeduction)),
    taxWithheld: f(sum((l) => l.taxWithheld)),
    otherAdjustments: f(sum((l) => l.otherAdjustment)),
    expectedPayout: f(expected),
    actualPayout: actualPayout === null ? null : f(parseUnits(actualPayout)),
    payoutVariance: actualPayout === null ? null : f(parseUnits(actualPayout) - expected),
    commissionVariance: f(commissionVariance),
  };
}

/** Agreed commission for a gross amount, rounded to the currency's minor unit. */
export function commissionAt(gross: string, ratePct: string, currency: string): string {
  return formatUnits(percentOf(parseUnits(gross), parseUnits(ratePct), currencyMinorUnits(currency)), 4);
}
