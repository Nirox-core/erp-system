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

/** The rows of a mixed parcel that are sent, in order: a form finds the position of a wrong row in here. */
export const bucketRowsSent = (rows: readonly BatchRow[]): BatchRow[] => rows.filter((row) => row.quantity.trim() !== "" && unitsOrNull(row.quantity) !== BigInt(0));

/** Same, with the good / damaged part of a mixed parcel (bucketBatchesSchema). Blank rows are left out. */
export function bucketRowsPayload(rows: readonly BatchRow[]): (BatchPayload & { bucket: BatchBucket })[] {
  return bucketRowsSent(rows).map((row) => ({ ...batchRowsPayload([row], "")[0]!, bucket: row.bucket }));
}

/** Units of one product coming back from an order, by the condition they were graded. */
export type ArrivingUnits = { available: bigint; damaged: bigint };

/** What the user named, else one row per condition; the batch is filled in when the order shipped only one. */
export function arrivalRows(productId: string, named: BatchRow[] | undefined, shippedBatchIds: readonly string[], units: ArrivingUnits): BatchRow[] {
  if (named) return named;
  return (["available", "damaged"] as const)
    .filter((bucket) => units[bucket] > BigInt(0))
    .map((bucket) => ({
      ...newBatchRow({ bucket, quantity: formatUnits(units[bucket]), batchId: shippedBatchIds.length === 1 ? shippedBatchIds[0] : "" }),
      key: `${productId}-${bucket}`,
    }));
}

/** Damaged units may go without a batch when the order knows what it shipped: the server then uses those batches. */
export function arrivalRowsSent(rows: readonly BatchRow[], orderKnowsBatches: boolean): BatchRow[] {
  const named = rows.some((r) => r.bucket === "damaged" && (r.batchId || r.batchNumber.trim() || r.expiryDate));
  return bucketRowsSent(rows.filter((r) => named || !orderKnowsBatches || r.bucket !== "damaged"));
}

export const arrivalPayload = (rows: readonly BatchRow[], orderKnowsBatches: boolean) => bucketRowsPayload(arrivalRowsSent(rows, orderKnowsBatches));
