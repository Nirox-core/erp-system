/**
 * Bulk packing print: merge ready 4 × 6 labels, optionally interleaved with item sheets.
 * Caps at 50 selected orders. Missing labels are skipped and reported; zero printable orders is refused.
 */
import { mergePdfPages } from "./label-crop.ts";

export const BULK_PRINT_MAX = 50;
export const BULK_PRINT_MODES = ["labels_only", "labels_and_sheets"] as const;
export type BulkPrintMode = (typeof BULK_PRINT_MODES)[number];

export type BulkPrintOrder = {
  orderId: string;
  orderNumber: string;
  croppedPdf: Uint8Array | null;
  itemSheetPdf: Uint8Array | null;
};

export class BulkPrintError extends Error {
  readonly code: "too_many" | "none_printable" | "empty";
  constructor(code: "too_many" | "none_printable" | "empty", message: string) {
    super(message);
    this.name = "BulkPrintError";
    this.code = code;
  }
}

export async function mergeBulkPrint(
  orders: readonly BulkPrintOrder[],
  mode: BulkPrintMode
): Promise<{ pdf: Uint8Array; printedIds: string[]; skipped: { orderId: string; orderNumber: string }[] }> {
  if (orders.length === 0) throw new BulkPrintError("empty", "No orders selected");
  if (orders.length > BULK_PRINT_MAX) throw new BulkPrintError("too_many", "At most 50 orders can be printed at once");
  const skipped: { orderId: string; orderNumber: string }[] = [];
  const parts: Uint8Array[] = [];
  const printedIds: string[] = [];
  for (const order of orders) {
    if (!order.croppedPdf) {
      skipped.push({ orderId: order.orderId, orderNumber: order.orderNumber });
      continue;
    }
    parts.push(order.croppedPdf);
    if (mode === "labels_and_sheets") {
      if (!order.itemSheetPdf) {
        skipped.push({ orderId: order.orderId, orderNumber: order.orderNumber });
        parts.pop();
        continue;
      }
      parts.push(order.itemSheetPdf);
    }
    printedIds.push(order.orderId);
  }
  if (printedIds.length === 0) throw new BulkPrintError("none_printable", "None of the selected orders has a label");
  return { pdf: await mergePdfPages(parts), printedIds, skipped };
}
