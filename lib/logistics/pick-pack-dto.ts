/** Pick list and packing DTOs. No prices, costs or totals: warehouse staff read all of it. */
import type { PickLine, PickListStatus } from "./pick-list-core";
import type { PackingItem } from "./packing-scan";

export type PickListItem = {
  id: string;
  number: string;
  status: PickListStatus;
  warehouseId: string;
  warehouseCode: string;
  orderCount: number;
  /** Different products, and different batches among them. */
  itemCount: number;
  batchCount: number;
  createdBy: string | null;
  createdAt: string;
  closedAt: string | null;
};
export type PickListOrder = {
  orderId: string;
  orderNumber: string;
  channel: string;
  status: string;
  /** Cancelled and returned orders stay on the list but are no longer picked. */
  excluded: boolean;
};
/** A line without a catalog product: picked by its name. */
export type ManualItem = { orderId: string; orderNumber: string; name: string; sku: string | null; quantity: string };
/** Boxes, tape and other packing material to take along. A reminder: never scanned, never blocks packing. */
export type AssociatedItem = { productId: string; sku: string; name: string; uom: string; quantityNeeded: string };
export type CombinedPickList = PickListItem & {
  warehouseName: string;
  orders: PickListOrder[];
  lines: PickLine[];
  manualItems: ManualItem[];
  /** Added up over the orders still on the list. */
  associatedItems: AssociatedItem[];
  /** Some line holds a batch that has expired: reallocate the order before packing. */
  hasExpiredBatches: boolean;
};

/** An order that can go on a new pick list now. */
export type ReadyOrder = { orderId: string; orderNumber: string; channel: string; storeName: string | null; status: string; warehouseId: string | null };
export type PickListProblem = { orderId: string; orderNumber: string | null; reason: string };

export type PackingBlock = "status" | "already_verified" | "stock_not_reserved" | "reserved_batch_expired";
export type OrderPackingDetail = {
  orderId: string;
  orderNumber: string;
  status: string;
  warehouseId: string | null;
  updatedAt: string;
  shippingName: string | null;
  channel: string;
  requiredItems: PackingItem[];
  manualItems: Omit<ManualItem, "orderId" | "orderNumber">[];
  associatedItems: AssociatedItem[];
  /** Null: the order can be packed now. */
  blocked: PackingBlock | null;
  /** The last packing scan that still matches the order. */
  verifiedAt: string | null;
};
export type PackingLookup = {
  order: OrderPackingDetail | null;
  /** Set when several orders share the number (two stores, for example); the packer picks one. */
  matches: { orderId: string; orderNumber: string; channel: string; storeName: string | null; status: string }[];
};
export type PackingCompleted = { orderId: string; orderNumber: string | null; status: "packed"; packedAt: string; updatedAt: string; verificationId: string; units: string; replayed: boolean };
