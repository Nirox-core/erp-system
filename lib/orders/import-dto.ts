/** Result of an order upload (preview and commit). Client-safe types. */
import type { OversoldStore } from "@/lib/marketplace/store-queries";

import type { ImportShortage, OrderImportIssue, OrderImportPreset, OrderImportSkip } from "./csv-import";

export type OrderImportOrderPreview = {
  ref: string;
  rows: number[];
  lineCount: number;
  customerName: string | null;
  orderDate: string | null;
  paymentType: "prepaid" | "cod";
  /** Shipping paid by the buyer that becomes a transport line; null when there is none, or no transport item is set up. */
  shippingFee: string | null;
  /** Null when the order has errors. */
  grandTotal: string | null;
  status: "ready" | "error";
  /** The live order that already has this number. */
  existingOrder: { id: string; number: string } | null;
};

export type OrderImportResult = {
  /** rejected: a commit of a file with errors; nothing was saved. replayed: this upload was already saved, `created` is its result. */
  status: "preview" | "rejected" | "committed" | "replayed";
  preset: OrderImportPreset;
  batchId: string | null;
  summary: { totalRows: number; orders: number; readyOrders: number; skippedRows: number; errors: number; warnings: number; currency: string | null; grandTotal: string | null };
  orders: OrderImportOrderPreview[];
  errors: OrderImportIssue[];
  warnings: OrderImportIssue[];
  shortages: ImportShortage[];
  skipped: OrderImportSkip[];
  created: { orderId: string; orderNumber: string; ref: string }[];
  /** Hand-listed stores that now show more units than are left. */
  oversoldStores: OversoldStore[];
};
