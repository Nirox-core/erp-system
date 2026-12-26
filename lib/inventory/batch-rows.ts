/** Form rows for the batch inputs of every stock form. Pure: the browser and the unit tests share it. */
import { parseUnits, formatUnits } from "../money/decimal.ts";

export type BatchBucket = "available" | "damaged";
export type BatchRow = {
  key: string;
  /** An existing batch; "" = a new batch, described by the three fields below. */
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  mfgDate: string;
  quantity: string;
  bucket: BatchBucket;
};

export function newBatchRow(over: Partial<Omit<BatchRow, "key">> = {}): BatchRow {
  return { batchId: "", batchNumber: "", expiryDate: "", mfgDate: "", quantity: "", bucket: "available", ...over, key: crypto.randomUUID() };
}

/** Typed text -> units, or null while it is not a plain quantity yet. */
export function unitsOrNull(value: string): bigint | null {
  try {
    return parseUnits(value.trim());
  } catch {
    // Half-typed input is normal here; the server validates what is sent.
    return null;
  }
}

/** "7.0000" -> "7", as a person would type it. */
export const plainQuantity = (value: string): string => {
  const units = unitsOrNull(value);
  return units === null ? value : formatUnits(units);
};

/** "-5" -> "5": batch quantities are always positive, the movement carries the sign. */
export const withoutSign = (value: string): string => value.trim().replace(/^[+-]/, "");

/** A single batch with no quantity stands for the whole movement. */
const rowQuantity = (rows: readonly BatchRow[], row: BatchRow, target: string): string =>
  row.quantity.trim() || (rows.length === 1 ? withoutSign(target) : "");

/** What the rows add up to and whether that is the movement's quantity; null while something is not a number. */
export function batchTotal(rows: readonly BatchRow[], target: string): { total: string; matches: boolean } | null {
  const wanted = unitsOrNull(withoutSign(target));
  if (wanted === null) return null;
  let sum = BigInt(0);
  for (const row of rows) {
    const units = unitsOrNull(rowQuantity(rows, row, target) || "0");
    if (units === null) return null;
    sum += units;
  }
  return { total: formatUnits(sum), matches: sum === wanted };
}

type BatchPayload = { batchId?: string; batchNumber?: string; expiryDate?: string; mfgDate?: string | null; quantity: string };

/** Rows -> the `batches` input of the stock actions (stockBatchesSchema). */
export function batchRowsPayload(rows: readonly BatchRow[], target: string): BatchPayload[] {
  return rows.map((row) => ({
    ...(row.batchId ? { batchId: row.batchId } : { batchNumber: row.batchNumber, expiryDate: row.expiryDate, mfgDate: row.mfgDate || null }),
    quantity: rowQuantity(rows, row, target),
  }));
}

/** Same, with the good / damaged part of a mixed parcel (bucketBatchesSchema). Blank rows are left out. */
export function bucketRowsPayload(rows: readonly BatchRow[]): (BatchPayload & { bucket: BatchBucket })[] {
  return rows
    .filter((row) => row.quantity.trim() !== "" && unitsOrNull(row.quantity) !== BigInt(0))
    .map((row) => ({ ...batchRowsPayload([row], "")[0]!, bucket: row.bucket }));
}
