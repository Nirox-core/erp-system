/** Freight / COD variance (pure). Mirrors app.rpc_freight_record and the generated DB columns. */
import { formatUnits, parseUnits } from "../money/decimal.ts";

export type CodRemittanceStatus = "not_applicable" | "pending" | "partial" | "remitted";

export type FreightVariance = {
  freightVariance: string | null;
  weightVarianceKg: string | null;
  codOutstanding: string;
  codStatus: CodRemittanceStatus;
  /** Billed more, or weighed heavier, than booked: worth a dispute. */
  overcharged: boolean;
};

const diff = (a: string | null, b: string | null): bigint | null => (a === null || b === null ? null : parseUnits(a) - parseUnits(b));
const ZERO = BigInt(0);

export function freightVariance(row: {
  expectedAmount: string | null;
  billedAmount: string | null;
  quotedWeightKg: string | null;
  billedWeightKg: string | null;
  codExpected: string;
  codRemitted: string | null;
}): FreightVariance {
  const money = diff(row.billedAmount, row.expectedAmount);
  const weight = diff(row.billedWeightKg, row.quotedWeightKg);
  const expected = parseUnits(row.codExpected);
  const remitted = parseUnits(row.codRemitted ?? "0");
  const codStatus: CodRemittanceStatus =
    expected === ZERO && remitted === ZERO ? "not_applicable" : remitted === ZERO ? "pending" : remitted < expected ? "partial" : "remitted";
  return {
    freightVariance: money === null ? null : formatUnits(money, 4),
    weightVarianceKg: weight === null ? null : formatUnits(weight, 4),
    codOutstanding: formatUnits(expected > remitted ? expected - remitted : ZERO, 4),
    codStatus,
    overcharged: (money !== null && money > ZERO) || (weight !== null && weight > ZERO),
  };
}
