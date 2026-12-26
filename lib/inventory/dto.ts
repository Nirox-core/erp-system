/** Stage 3A read DTOs. Quantities are NUMERIC text. No batch or stock count DTO has a cost field, for any role. */
import type { ExpiryStatus } from "./batches";
import type { StockCountStatus, StockCountSummary } from "./counts";

export type StockBatchDTO = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  warehouseId: string;
  warehouseCode: string;
  batchNumber: string;
  mfgDate: string | null;
  expiryDate: string;
  status: ExpiryStatus;
  /** Negative once expired; 0 on the expiry date itself (still sellable). */
  daysLeft: number;
  /** 1 = ships first at this location; null for expired or empty batches. */
  fefoRank: number | null;
  availableQty: string;
  reservedQty: string;
  damagedQty: string;
  inTransitQty: string;
};

export type ProductBatchesResult = { today: string; batches: StockBatchDTO[] };

export type ExpiringBatchesResult = {
  /** Today in the workspace's time zone. */
  today: string;
  expired: StockBatchDTO[];
  expiringSoon: StockBatchDTO[];
  totals: { expired: number; expiringSoon: number };
};

/** Which batches an order holds or shipped. `mustReallocate` = held but expired: dispatch is refused until it is reallocated. */
export type OrderBatchAllocationDTO = {
  batchId: string;
  productId: string;
  sku: string;
  batchNumber: string;
  expiryDate: string;
  reservedQty: string;
  fulfilledQty: string;
  returnedQty: string;
  /** Shipped and not yet returned: the most an RTO can bring back. */
  returnableQty: string;
  mustReallocate: boolean;
  /** The batch is past its date and units of it are still held or booked out for this order. */
  expired: boolean;
};

export type StockCountListItem = {
  id: string;
  countNumber: string;
  status: StockCountStatus;
  warehouseId: string;
  warehouseCode: string;
  binCode: string | null;
  lineCount: number;
  countedCount: number;
  varianceCount: number;
  createdByName: string | null;
  createdAt: string;
  submittedAt: string | null;
  postedAt: string | null;
  updatedAt: string;
};

export type StockCountListResult = { rows: StockCountListItem[]; total: number; page: number; pageSize: number };

export type StockCountLineDTO = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  uom: string;
  barcode: string | null;
  batch: { id: string; batchNumber: string; expiryDate: string } | null;
  /** On the shelf (available + reserved) when the line was listed, or counted again. */
  expectedQty: string;
  countedQty: string | null;
  varianceQty: string | null;
  reason: string | null;
  countedByName: string | null;
  countedAt: string | null;
  /** Stock on the shelf changed since: count again (and send `seenQty` = onHandQty) before approval can post. */
  stockMoved: boolean;
  /** On the shelf right now; the expected quantity once the count is closed. */
  onHandQty: string;
};

export type StockCountDetailDTO = {
  id: string;
  countNumber: string;
  status: StockCountStatus;
  warehouseId: string;
  warehouseCode: string;
  binCode: string | null;
  notes: string | null;
  createdByName: string | null;
  submittedByName: string | null;
  approvedByName: string | null;
  cancelReason: string | null;
  createdAt: string;
  submittedAt: string | null;
  postedAt: string | null;
  cancelledAt: string | null;
  /** Send back as `expectedUpdatedAt`. */
  updatedAt: string;
  summary: StockCountSummary;
  lines: StockCountLineDTO[];
};

export type StockCountSaved = {
  sessionId: string;
  countNumber: string;
  status: StockCountStatus;
  updatedAt: string;
  savedCount: number;
  /** Lines whose stock moved since they were listed: ask for a recount. */
  movedLineIds: string[];
  /** The count was waiting for approval and is open again. */
  reopened: boolean;
};

export type StockCountPosted = {
  sessionId: string;
  countNumber: string;
  status: StockCountStatus;
  updatedAt: string;
  adjustedLines: number;
  unitsAdded: string;
  unitsRemoved: string;
  /** The approver counted some of the lines too (allowed, and logged). */
  countedByApprover: boolean;
  replayed: boolean;
};

export type BuyingListDraftResult = {
  purchaseOrderId: string;
  poNumber: string;
  status: "draft";
  total: string;
  currency: string;
  /** Lines without any known price (up to 20 SKUs): they are on the draft at 0. */
  unpricedSkus: string[];
  replayed: boolean;
};
