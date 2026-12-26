import type { ConnectorId } from "@/adapters/marketplace/types";
import { connectorFor } from "../../adapters/marketplace/registry.ts";
import type { ConnectionStatus, ListingDTO, ListingStatus } from "@/lib/marketplace/dto";

/** i18n key under the `channels` namespace (e.g. `amazon_in`, `flipkart`). */
export function channelLabelKey(channel: string, region: string, connectorId?: ConnectorId | null): string {
  const id = connectorId ?? connectorFor(channel, region);
  if (id) return id;
  const families = [
    "amazon",
    "flipkart",
    "shopify",
    "woocommerce",
    "meesho",
    "ebay",
    "walmart",
    "noon",
    "sandbox_simulator",
    "pos",
    "b2b",
  ] as const;
  if ((families as readonly string[]).includes(channel)) return channel;
  return "other";
}

export function connectionStatusLabelKey(status: ConnectionStatus): `connectionStatus.${ConnectionStatus}` {
  return `connectionStatus.${status}`;
}

export function listingStatusLabelKey(status: ListingStatus): `listingStatus.${ListingStatus}` {
  return `listingStatus.${status}`;
}

const LISTING_STATUSES: readonly string[] = ["draft", "queued", "live", "rejected", "deactivating", "inactive", "error"] satisfies ListingStatus[];

/** Database text -> status. Anything unknown needs a person to look at it; it is never shown as live. */
export function parseListingStatus(raw: string): ListingStatus {
  return LISTING_STATUSES.includes(raw) ? (raw as ListingStatus) : "error";
}

/** Refused by the marketplace, or failed for good: shown as "Action required" everywhere. */
export function listingNeedsAction(status: ListingStatus): boolean {
  return status === "rejected" || status === "error";
}

/** A publish, update or take-down is waiting; a stock push does not lock the listing. */
export function listingBusy(listing: Pick<ListingDTO, "status" | "pendingJob">): boolean {
  if (listing.status === "queued" || listing.status === "deactivating") return true;
  return listing.pendingJob !== null && listing.pendingJob.jobType !== "inventory_push";
}

export function listingStatusTone(status: ListingStatus): "neutral" | "info" | "success" | "warning" | "danger" {
  switch (status) {
    case "live":
      return "success";
    case "queued":
      return "info";
    case "draft":
    case "inactive":
    case "deactivating":
      return "neutral";
    case "rejected":
    case "error":
      return "warning";
    default:
      return "neutral";
  }
}

export function connectionStatusTone(status: ConnectionStatus): "neutral" | "info" | "success" | "warning" | "danger" {
  switch (status) {
    case "connected":
      return "success";
    case "sandbox":
      return "info";
    case "pending":
      return "neutral";
    case "error":
      return "warning";
    case "disconnected":
      return "neutral";
    default:
      return "neutral";
  }
}

/** User-facing listing status (maps raw enums to product copy). */
export function listingStatusDisplayKey(status: ListingStatus): string {
  if (status === "queued") return "listingStatus.queued";
  if (listingNeedsAction(status)) return "listingStatus.actionRequired";
  return listingStatusLabelKey(status);
}