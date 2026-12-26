/** Stock count arithmetic (pure, exact decimals). Postgres generates variance_qty with the same rule. */
import { formatUnits, parseUnits } from "../money/decimal.ts";

export const STOCK_COUNT_STATUSES = ["draft", "in_progress", "pending_approval", "posted", "cancelled"] as const;
export type StockCountStatus = (typeof STOCK_COUNT_STATUSES)[number];

const ZERO = BigInt(0);

/** counted - expected; null until someone has counted the line (an uncounted line is never read as zero). */
export function countVariance(expected: string, counted: string | null): string | null {
  return counted === null ? null : formatUnits(parseUnits(counted) - parseUnits(expected), 4);
}

export type StockCountSummary = {
  lines: number;
  counted: number;
  uncounted: number;
  linesWithVariance: number;
  unitsAdded: string;
  unitsRemoved: string;
};

export function countSummary(lines: readonly { expectedQty: string; countedQty: string | null }[]): StockCountSummary {
  let counted = 0;
  let linesWithVariance = 0;
  let added = ZERO;
  let removed = ZERO;
  for (const line of lines) {
    const variance = countVariance(line.expectedQty, line.countedQty);
    if (variance === null) continue;
    counted += 1;
    const units = parseUnits(variance);
    if (units !== ZERO) linesWithVariance += 1;
    if (units > ZERO) added += units;
    else removed -= units;
  }
  return {
    lines: lines.length,
    counted,
    uncounted: lines.length - counted,
    linesWithVariance,
    unitsAdded: formatUnits(added, 4),
    unitsRemoved: formatUnits(removed, 4),
  };
}
