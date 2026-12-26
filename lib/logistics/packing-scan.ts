/**
 * Packing scan matcher (pure, client-safe): tells the packer at once what is wrong. app.rpc_order_pack_verify repeats every
 * check in Postgres, so nothing here is trusted.
 */
import { formatUnits, parseUnits } from "../money/decimal.ts";

export type PackingBatch = { batchId: string; batchNumber: string; expiryDate: string; requiredQty: string; expired: boolean };
export type PackingItem = {
  productId: string;
  sku: string;
  barcode: string | null;
  name: string;
  uom: string;
  requiredQty: string;
  trackExpiry: boolean;
  reservedBatches: PackingBatch[];
};
/** `${productId}|${batchId or ""}` -> scanned quantity. */
export type PackingProgress = Readonly<Record<string, string>>;
export type PackingRefusal = "unknown_item" | "batch_required" | "wrong_batch" | "reserved_batch_expired" | "over_scanned" | "invalid_quantity";
export type PackingScanResult =
  | { ok: true; progress: PackingProgress; productId: string; batchId: string | null; scannedQty: string; requiredQty: string }
  | { ok: false; code: PackingRefusal; productId: string | null };

const key = (productId: string, batchId: string | null) => `${productId}|${batchId ?? ""}`;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A barcode wins over a SKU, and an exact match over one that differs only in case. */
function findItem(items: readonly PackingItem[], code: string): PackingItem | null {
  const c = code.trim();
  if (!c) return null;
  return items.find((i) => i.barcode === c) ?? items.find((i) => i.sku === c) ?? items.find((i) => (i.barcode !== null && same(i.barcode, c)) || same(i.sku, c)) ?? null;
}

/**
 * One scan. A product with expiry dates needs the batch number read from the pack. When the same number is held with two
 * expiry dates, `expiryDate` decides; without it the batch that still needs units is taken, first expiry first.
 */
export function applyPackingScan(
  items: readonly PackingItem[],
  progress: PackingProgress,
  scan: { code: string; quantity?: string; batchNumber?: string | null; expiryDate?: string | null }
): PackingScanResult {
  const item = findItem(items, scan.code);
  if (!item) return { ok: false, code: "unknown_item", productId: null };
  const refuse = (code: PackingRefusal): PackingScanResult => ({ ok: false, code, productId: item.productId });
  const raw = (scan.quantity ?? "1").trim();
  if (!/^\d{1,10}(\.\d{1,4})?$/.test(raw) || parseUnits(raw) === BigInt(0)) return refuse("invalid_quantity");
  const quantity = parseUnits(raw);
  const scanned = (batchId: string | null) => parseUnits(progress[key(item.productId, batchId)] ?? "0");

  let batchId: string | null = null;
  let required = parseUnits(item.requiredQty);
  if (item.trackExpiry) {
    const number = scan.batchNumber?.trim();
    if (!number) return refuse("batch_required");
    const held = item.reservedBatches
      .filter((b) => same(b.batchNumber, number) && (!scan.expiryDate || b.expiryDate === scan.expiryDate))
      .sort((a, b) => (a.expiryDate < b.expiryDate ? -1 : 1));
    if (held.length === 0) return refuse("wrong_batch");
    const batch = held.find((b) => scanned(b.batchId) + quantity <= parseUnits(b.requiredQty)) ?? held[0];
    if (batch.expired) return refuse("reserved_batch_expired");
    batchId = batch.batchId;
    required = parseUnits(batch.requiredQty);
  }
  const total = scanned(batchId) + quantity;
  if (total > required) return refuse("over_scanned");
  const scannedQty = formatUnits(total);
  return { ok: true, progress: { ...progress, [key(item.productId, batchId)]: scannedQty }, productId: item.productId, batchId, scannedQty, requiredQty: formatUnits(required) };
}

/** The item a scanned code stands for, when the order has it. */
export const packingItemFor = (items: readonly PackingItem[], code: string): PackingItem | null => findItem(items, code);

/** After the order was loaded again: keeps what was scanned as far as the order still needs it. */
export function carryPackingProgress(items: readonly PackingItem[], progress: PackingProgress): PackingProgress {
  const kept: Record<string, string> = {};
  for (const item of items) {
    const parts = item.trackExpiry ? item.reservedBatches.map((b) => ({ batchId: b.batchId as string | null, required: b.requiredQty })) : [{ batchId: null, required: item.requiredQty }];
    for (const p of parts) {
      const k = key(item.productId, p.batchId);
      const scanned = progress[k];
      if (scanned !== undefined && parseUnits(scanned) <= parseUnits(p.required)) kept[k] = scanned;
    }
  }
  return kept;
}

/** Units still to scan per item; `complete` when every batch and item is exact. An expired batch can never complete. */
export function packingRemaining(items: readonly PackingItem[], progress: PackingProgress): { complete: boolean; remaining: { productId: string; batchId: string | null; quantity: string }[] } {
  const remaining: { productId: string; batchId: string | null; quantity: string }[] = [];
  let expired = false;
  for (const item of items) {
    const parts = item.trackExpiry ? item.reservedBatches.map((b) => ({ batchId: b.batchId as string | null, required: b.requiredQty })) : [{ batchId: null, required: item.requiredQty }];
    if (item.trackExpiry && item.reservedBatches.length === 0) remaining.push({ productId: item.productId, batchId: null, quantity: item.requiredQty });
    expired ||= item.reservedBatches.some((b) => b.expired);
    for (const p of parts) {
      const left = parseUnits(p.required) - parseUnits(progress[key(item.productId, p.batchId)] ?? "0");
      if (left !== BigInt(0)) remaining.push({ productId: item.productId, batchId: p.batchId, quantity: formatUnits(left) });
    }
  }
  return { complete: remaining.length === 0 && !expired, remaining };
}

/** Progress -> `scans` of completeOrderPackingAction. */
export function packingScans(progress: PackingProgress): { productId: string; batchId: string | null; scannedQty: string }[] {
  return Object.entries(progress).map(([k, scannedQty]) => {
    const [productId, batchId] = k.split("|");
    return { productId, batchId: batchId || null, scannedQty };
  });
}
