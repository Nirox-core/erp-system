export type MarketplaceRegion = "IN" | "US" | "UK" | "EU" | "AE" | "GLOBAL";

/** Phase 4: Region-tagged marketplace adapter interface. */
export interface MarketplaceAdapter {
  readonly region: MarketplaceRegion;
  readonly channelId: string;
}