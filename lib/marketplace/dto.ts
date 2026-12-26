/**
 * Phase 4 DTOs returned by marketplace queries and actions. Never carry ciphertext, decrypted
 * credentials, cost prices, or margins. Manager-only fields are null for other roles.
 */
import type { ConnectorId, MarketplaceRegion, RegionPack, ValidationIssue } from "@/adapters/marketplace/types";

export type ConnectionStatus = "pending" | "connected" | "sandbox" | "error" | "disconnected";
export type ListingStatus = "draft" | "queued" | "live" | "rejected" | "deactivating" | "inactive" | "error";
export type SyncJobType = "connection_test" | "listing_publish" | "listing_update" | "listing_deactivate" | "inventory_push";
export type SyncJobStatus = "queued" | "running" | "succeeded" | "failed" | "dead" | "cancelled";

export type ConnectionDTO = {
  id: string;
  /** Null for rows the adapter layer does not sync (e.g. `pos`). */
  connectorId: ConnectorId | null;
  channel: string;
  region: string;
  mode: "sandbox" | "live";
  status: ConnectionStatus;
  displayName: string | null;
  syncable: boolean;
  bufferStock: number;
  maxListingQty: number | null;
  inventorySyncEnabled: boolean;
  stockWarehouseIds: string[];
  lastSyncAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Managers only (null otherwise). */
  accountRef: string | null;
  credentialPreview: Record<string, string> | null;
  credentialsSet: boolean | null;
  credentialsUpdatedAt: string | null;
};

export type SkuMappingDTO = {
  id: string;
  connectionId: string;
  productId: string;
  productSku: string;
  productName: string;
  externalSku: string;
  externalListingId: string | null;
  bufferStock: number | null;
  maxListingQty: number | null;
  inventorySyncEnabled: boolean;
  effectiveBufferStock: number;
  effectiveMaxListingQty: number | null;
  listingId: string | null;
  listingStatus: ListingStatus | null;
  updatedAt: string;
};

export type ListingDTO = {
  id: string;
  connectionId: string;
  connectorId: ConnectorId | null;
  channel: string;
  region: string;
  sandbox: boolean;
  skuMappingId: string;
  productId: string;
  productSku: string;
  productName: string;
  externalSku: string;
  externalListingId: string | null;
  /** SKU-mapping overrides (null = inherit the connection's rule). */
  bufferStock: number | null;
  maxListingQty: number | null;
  inventorySyncEnabled: boolean;
  status: ListingStatus;
  title: string | null;
  sellingPrice: string | null;
  mrp: string | null;
  currency: string | null;
  attributes: Record<string, unknown>;
  validationErrors: ValidationIssue[];
  /** The item is up at the marketplace, whatever the last answer was. */
  onChannel: boolean;
  /** Why the last publish / update / deactivate was refused or failed; null while live. */
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastPushedQty: number | null;
  lastPublishedAt: string | null;
  lastInventoryPushAt: string | null;
  statusChangedAt: string;
  updatedAt: string;
  /** Managers only: the in-flight queue job for this listing, if any. */
  pendingJob: { id: string; jobType: SyncJobType; status: SyncJobStatus } | null;
};

export type ListingListResult = { rows: ListingDTO[]; total: number; page: number; pageSize: number };

export type SyncJobDTO = {
  id: string;
  connectionId: string;
  listingId: string | null;
  jobType: SyncJobType;
  status: SyncJobStatus;
  attempts: number;
  maxAttempts: number;
  runAfter: string;
  lastErrorCode: string | null;
  lastError: string | null;
  createdAt: string;
  completedAt: string | null;
  retryable: boolean;
};

export type SyncLogDTO = {
  id: string;
  connectionId: string | null;
  jobId: string | null;
  listingId: string | null;
  event: string;
  status: "success" | "retry" | "failed" | "dead" | "skipped";
  attempt: number | null;
  durationMs: number | null;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  /** Already redacted by the DB trigger. */
  payload: Record<string, unknown>;
  createdAt: string;
};

export type SyncHealthDTO = { queued: number; running: number; failed: number; dead: number };

export type ConnectorCatalogEntry = {
  id: ConnectorId;
  family: string;
  packs: readonly RegionPack[];
  regions: readonly MarketplaceRegion[];
  accountRefField: string | null;
  credentialFields: { key: string; secret: boolean; maxLength: number }[];
  attributes: { key: string; required: boolean; kind: string; fallback: string | null }[];
  /** False until a live transport ships; live connections fail closed (`live_not_enabled`). */
  liveCallsEnabled: boolean;
};

export type ConnectionMutationResult = { connectionId: string; status: ConnectionStatus; testJobId: string | null };
export type ListingMutationResult = {
  listingId: string;
  skuMappingId: string;
  /** An unpublished listing already existed and was changed. */
  replaced: boolean;
};
export type EnqueueResult = { jobId: string; replayed: boolean };
export type SandboxRunResult = { claimed: number; succeeded: number; failed: number; retried: number; leaseLost: number };
