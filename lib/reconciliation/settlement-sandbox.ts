/**
 * Sandbox settlement generator (pure, deterministic per settlement reference). Fee schedules are
 * typical published shapes, not any seller's contract. Every batch contains deliberate problems:
 * commission overcharges, an over-deducted RTO, an order the ERP does not know and a short bank payout.
 */
import { currencyMinorUnits, currencyUnit, formatUnits, parseUnits, percentOf, roundToCurrency } from "../money/decimal.ts";
import { seededInt } from "./seeded.ts";
import { commissionAt, settlementTotals, type SettlementLine } from "./settlement-math.ts";

export const SANDBOX_SETTLEMENT_CHANNELS = ["amazon", "flipkart", "shopify"] as const;
export type SandboxSettlementChannel = (typeof SANDBOX_SETTLEMENT_CHANNELS)[number];

type FeeSchedule = { commissionPct: string; platformPct: string; shippingPct: string; taxPct: string };
const FEES: Record<SandboxSettlementChannel, FeeSchedule> = {
  amazon: { commissionPct: "15", platformPct: "1.8", shippingPct: "6", taxPct: "1" },
  flipkart: { commissionPct: "14", platformPct: "2", shippingPct: "5.5", taxPct: "1" },
  shopify: { commissionPct: "2", platformPct: "0.5", shippingPct: "0", taxPct: "0" },
};

export type SandboxOrder = { externalOrderId: string; grandTotal: string; returned: boolean };

export function generateSandboxSettlement(input: {
  channel: SandboxSettlementChannel;
  settlementRef: string;
  currency: string;
  orders: readonly SandboxOrder[];
}): { lines: SettlementLine[]; actualPayout: string } {
  const fees = FEES[input.channel];
  const minor = currencyMinorUnits(input.currency);
  const seed = `${input.channel}:${input.settlementRef}`;
  const pct = (amount: string, rate: string) => formatUnits(percentOf(parseUnits(amount), parseUnits(rate), minor), 4);
  const orders = input.orders.length > 0 ? [...input.orders] : demoOrders(seed, minor);
  // Not in the ERP on purpose: a sale the merchant never imported.
  orders.push({ externalOrderId: `SBX-UNKNOWN-${seededInt(`${seed}:unknown`, 900_000) + 100_000}`, grandTotal: wholeAmount(499, minor), returned: false });

  const lines = orders.map((order, i): SettlementLine => {
    if (order.returned) {
      return {
        lineType: "rto", externalOrderId: order.externalOrderId, grossAmount: "0", commission: "0", platformFee: "0", shippingCharge: "0",
        // Forward + reverse freight, twice the agreed rate.
        returnDeduction: pct(order.grandTotal, "12"), taxWithheld: "0", otherAdjustment: "0", expectedCommission: null,
      };
    }
    const agreed = commissionAt(order.grandTotal, fees.commissionPct, input.currency);
    const overcharged = i === 0 || seededInt(`${seed}:${order.externalOrderId}`, 5) === 0;
    const extra = overcharged ? pct(order.grandTotal, "2.5") : "0";
    return {
      lineType: "sale", externalOrderId: order.externalOrderId, grossAmount: order.grandTotal,
      commission: formatUnits(parseUnits(agreed) + parseUnits(extra), 4), platformFee: pct(order.grandTotal, fees.platformPct),
      shippingCharge: pct(order.grandTotal, fees.shippingPct), returnDeduction: "0", taxWithheld: pct(order.grandTotal, fees.taxPct),
      otherAdjustment: "0", expectedCommission: agreed,
    };
  });
  const expected = parseUnits(settlementTotals(lines, null).expectedPayout);
  // The bank received a little less than the statement says (at least one minor unit).
  const cut = roundToCurrency(percentOf(expected < BigInt(0) ? -expected : expected, parseUnits("1.5"), minor), input.currency);
  const actual = expected - (cut > BigInt(0) ? cut : currencyUnit(input.currency));
  return { lines, actualPayout: formatUnits(actual, 4) };
}

function wholeAmount(value: number, minor: number): string {
  return minor === 0 ? String(value) : `${value}.00`;
}

function demoOrders(seed: string, minor: number): SandboxOrder[] {
  return Array.from({ length: 11 }, (_, i) => ({
    externalOrderId: `SBX-${seededInt(`${seed}:${i}`, 9_000_000) + 1_000_000}-${i + 1}`,
    grandTotal: wholeAmount(350 + seededInt(`${seed}:amount:${i}`, 2400), minor),
    returned: i % 5 === 4,
  }));
}
