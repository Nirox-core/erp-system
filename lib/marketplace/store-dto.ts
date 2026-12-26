import type { ConnectorId } from "@/adapters/marketplace/types";

import type { ListingStatus } from "./dto";
import type { StoreStockStatus } from "./stock-status";

export type ManualStoreDTO = {
  id: string;
  name: string;
  url: string | null;
  archived: boolean;
  /** Ticked SKUs. */
  listedCount: number;
  updatedAt: string;
};

/** For pickers and filters. Channel names are translated from channel / region / connector. */
export type StoreOption =
  | { ref: string; kind: "manual"; name: string }
  | { ref: string; kind: "channel"; name: string | null; channel: string; region: string; connectorId: ConnectorId | null; sandbox: boolean };

/** One store on a product's Channels tab. The hand tick and the live sync are separate facts. */
export type ProductStoreDTO = {
  store: StoreOption;
  storeUrl: string | null;
  listed: boolean;
  itemUrl: string | null;
  websiteQty: number | null;
  lastCheckedAt: string | null;
  /** Null until the store was first ticked for this SKU. */
  updatedAt: string | null;
  /** The synced listing on a connected channel, if there is one. */
  sync: { listingId: string; status: ListingStatus; errorCode: string | null; errorMessage: string | null; externalSku: string; lastSentQty: number | null; lastSentAt: string | null; toSendQty: number | null } | null;
  /** Whole units we can sell on this store now; null = the SKU is not counted. */
  available: number | null;
  /** Null when the SKU is not listed here. */
  status: StoreStockStatus | null;
};

export type ProductStoresDTO = {
  stores: ProductStoreDTO[];
  /** SKUs in this product's variant family, this one included. */
  familySize: number;
};

export type PublishStockDTO = {
  isBundle: boolean;
  /** Keyed by connection. `units` null = the SKU is not counted, so only a cap gives a quantity. */
  connections: Record<string, { units: string | null; bufferStock: number; maxListingQty: number | null; syncEnabled: boolean; lastSentQty: number | null }>;
};
