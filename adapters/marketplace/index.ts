/**
 * Adapter factory. Sandbox connections always get the simulator; live connections always get
 * the live adapter (which fails closed until a transport is wired). There is no fallback from
 * one to the other.
 */
import { LiveMarketplaceAdapter } from "./live/adapter.ts";
import { DISABLED_TRANSPORT, type LiveAuth, type LiveTransport } from "./live/transport.ts";
import { SandboxMarketplaceAdapter } from "./sandbox.ts";
import type { ConnectorId, MarketplaceAdapter, MarketplaceRegion } from "./types.ts";

export type AdapterTarget = { connectorId: ConnectorId; region: MarketplaceRegion; connectionId: string };

export function createSandboxAdapter(target: AdapterTarget): MarketplaceAdapter {
  return new SandboxMarketplaceAdapter(target.connectorId, target.region, target.connectionId);
}

export function createLiveAdapter(
  target: AdapterTarget,
  auth: LiveAuth,
  transport: LiveTransport = DISABLED_TRANSPORT
): MarketplaceAdapter {
  return new LiveMarketplaceAdapter(target.connectorId, target.region, auth, transport);
}

export * from "./types.ts";
export { CONNECTORS, CONNECTOR_IDS, connectorFor, connectorsForPack, isConnectorId, MARKETPLACE_REGIONS } from "./registry.ts";
export { checkListingCompliance } from "./compliance.ts";
