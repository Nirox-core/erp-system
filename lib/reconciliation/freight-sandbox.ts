/** Sandbox carrier bill simulator (pure, deterministic per shipment): most bills match, some are re-weighed. */
import { currencyMinorUnits, divRound, formatUnits, parseUnits, percentOf, roundToCurrency } from "../money/decimal.ts";
import type { FreightBillRow } from "./freight-csv.ts";
import { seededInt } from "./seeded.ts";

export type UnbilledShipment = {
  shipmentId: string;
  currency: string;
  expectedAmount: string | null;
  quotedWeightKg: string | null;
  codExpected: string;
};

export function simulateCarrierBills(rows: readonly UnbilledShipment[], billDate: string): FreightBillRow[] {
  return rows.map((row) => {
    const roll = seededInt(row.shipmentId, 100);
    const minor = currencyMinorUnits(row.currency);
    const quoted = parseUnits(row.quotedWeightKg ?? "0.5");
    const expected = roundToCurrency(parseUnits(row.expectedAmount ?? "60"), row.currency);
    // 30%: re-weighed one or two 0.5 kg slabs up, freight scaled with the weight. 10%: fuel surcharge only.
    const extraWeight = roll < 30 ? BigInt(5000) * BigInt(1 + (roll % 2)) : BigInt(0);
    const weight = quoted + extraWeight;
    let billed = expected;
    if (extraWeight > BigInt(0) && quoted > BigInt(0)) billed = roundToCurrency(divRound(expected * weight, quoted), row.currency);
    else if (roll < 40) billed = expected + percentOf(expected, parseUnits("8"), minor);
    const cod = parseUnits(row.codExpected);
    const bill: FreightBillRow = {
      shipmentId: row.shipmentId,
      billedAmount: formatUnits(billed, 4),
      billedWeightKg: formatUnits(weight, 4),
      billReference: `SBX-BILL-${billDate}`,
    };
    if (cod > BigInt(0) && roll < 85) {
      // 1 in 6 remittances arrives short.
      bill.codRemittedAmount = formatUnits(roll % 6 === 0 ? roundToCurrency(divRound(cod * BigInt(9), BigInt(10)), row.currency) : cod, 4);
      bill.codRemittedAt = billDate;
    }
    return bill;
  });
}
