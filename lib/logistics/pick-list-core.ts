/** Combined pick list: many orders -> one walk through the warehouse (pure, exact decimals, no prices). */
import { formatUnits, parseUnits } from "../money/decimal.ts";

export const PICK_LIST_STATUSES = ["open", "completed", "cancelled"] as const;
export type PickListStatus = (typeof PICK_LIST_STATUSES)[number];

/** What one order needs of one product (and one batch, for products with expiry dates). */
export type PickRow = {
  orderId: string;
  orderNumber: string;
  productId: string;
  sku: string;
  barcode: string | null;
  name: string;
  uom: string;
  binCode: string | null;
  trackExpiry: boolean;
  batchId: string | null;
  batchNumber: string | null;
  expiryDate: string | null;
  quantity: string;
  expired: boolean;
};
export type PickLine = Omit<PickRow, "orderId" | "orderNumber" | "quantity" | "expired"> & {
  totalQty: string;
  reservedBatchExpired: boolean;
  orders: { orderId: string; orderNumber: string; quantity: string }[];
};

/** Missing values last, everything else by code point: the same order on every machine. */
function compare(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/** One line per bin, product and batch; walking order: bin, SKU, first expiry, batch number. */
export function combinePickRows(rows: readonly PickRow[]): PickLine[] {
  const lines = new Map<string, PickLine & { units: bigint }>();
  for (const { orderId, orderNumber, quantity, expired, ...item } of rows) {
    const key = `${item.productId}|${item.batchId ?? ""}`;
    const line = lines.get(key) ?? { ...item, totalQty: "0", units: BigInt(0), reservedBatchExpired: false, orders: [] };
    line.units += parseUnits(quantity);
    line.reservedBatchExpired ||= expired;
    line.orders.push({ orderId, orderNumber, quantity: formatUnits(parseUnits(quantity)) });
    lines.set(key, line);
  }
  return [...lines.values()]
    .map(({ units, ...line }) => ({ ...line, totalQty: formatUnits(units), orders: line.orders.sort((a, b) => compare(a.orderNumber, b.orderNumber)) }))
    .sort((a, b) => compare(a.binCode, b.binCode) || compare(a.sku, b.sku) || compare(a.expiryDate, b.expiryDate) || compare(a.batchNumber, b.batchNumber) || compare(a.batchId, b.batchId));
}
