/**
 * Connector catalog: region packs, credential fields, and compliance attributes per connector.
 * Mirrors `app.channel_region_valid()` in migration 20251219000017 (the DB CHECK is the
 * source of truth for which (channel, region) pairs can be stored).
 */
import type { ChannelFamily, ConnectorId, MarketplaceRegion, RegionPack } from "./types.ts";

export const MARKETPLACE_REGIONS = ["IN", "US", "UK", "EU", "AE", "GLOBAL"] as const satisfies readonly MarketplaceRegion[];
const ALL_REGIONS: readonly MarketplaceRegion[] = MARKETPLACE_REGIONS;

export type CredentialField = {
  key: string;
  /** Secret fields are encrypted and only ever shown masked (last 4). */
  secret: boolean;
  /** Validation for the raw value (applied server-side by Zod). */
  pattern: RegExp;
  maxLength: number;
};

export type AttributeField = {
  key: string;
  required: boolean;
  kind: "text" | "code" | "integer" | "money" | "boolean";
  /** Fallback from the catalog product when the attribute is absent. */
  fallback?: "hsnSac" | "brand" | "barcode" | "category";
};

export type ConnectorDef = {
  id: ConnectorId;
  family: ChannelFamily;
  packs: readonly RegionPack[];
  regions: readonly MarketplaceRegion[];
  /** Non-secret identifier stored in `external_account_ref` (seller id, shop domain, ...). */
  accountRefField: string | null;
  credentialFields: readonly CredentialField[];
  attributes: readonly AttributeField[];
  /** Live payload builders exist (calls still fail closed until a transport is wired). */
  liveContract: "sp_api" | "flipkart_v3" | "shopify_admin" | "woocommerce_v3" | "stub";
};

const TOKEN = /^[\x21-\x7e]{8,4096}$/;
const IDENT = /^[A-Za-z0-9._:-]{2,120}$/;
const HOST = /^[a-z0-9][a-z0-9.-]{1,200}\.[a-z]{2,}$/;
const HTTPS_URL = /^https:\/\/[a-z0-9][a-z0-9.-]{1,200}\.[a-z]{2,}(\/[\x21-\x7e]{0,200})?$/i;

const secret = (key: string, maxLength = 4096): CredentialField => ({ key, secret: true, pattern: TOKEN, maxLength });
const ident = (key: string): CredentialField => ({ key, secret: false, pattern: IDENT, maxLength: 120 });

const AMAZON_CREDENTIALS: readonly CredentialField[] = [
  ident("sellerId"),
  secret("lwaClientId"),
  secret("lwaClientSecret"),
  secret("refreshToken"),
];

const AMAZON_ATTRIBUTES: readonly AttributeField[] = [
  { key: "productType", required: true, kind: "code" },
  { key: "brand", required: true, kind: "text", fallback: "brand" },
  { key: "condition", required: false, kind: "code" },
  { key: "brandApproved", required: false, kind: "boolean" },
];

const amazon = (id: ConnectorId, region: MarketplaceRegion, pack: RegionPack, extra: readonly AttributeField[] = []): ConnectorDef => ({
  id,
  family: "amazon",
  packs: [pack],
  regions: [region],
  accountRefField: "sellerId",
  credentialFields: AMAZON_CREDENTIALS,
  attributes: [...AMAZON_ATTRIBUTES, ...extra],
  liveContract: "sp_api",
});

export const CONNECTORS: Readonly<Record<ConnectorId, ConnectorDef>> = {
  amazon_in: amazon("amazon_in", "IN", "IN", [{ key: "hsn", required: true, kind: "code", fallback: "hsnSac" }]),
  amazon_na: amazon("amazon_na", "US", "GLOBAL"),
  amazon_uk: amazon("amazon_uk", "UK", "GLOBAL"),
  amazon_eu: amazon("amazon_eu", "EU", "GLOBAL", [{ key: "marketplaceId", required: false, kind: "code" }]),
  amazon_ae: amazon("amazon_ae", "AE", "GLOBAL"),
  flipkart: {
    id: "flipkart",
    family: "flipkart",
    packs: ["IN"],
    regions: ["IN"],
    accountRefField: "locationId",
    credentialFields: [ident("locationId"), secret("appId"), secret("appSecret")],
    attributes: [
      { key: "fsn", required: true, kind: "code" },
      { key: "hsn", required: true, kind: "code", fallback: "hsnSac" },
      { key: "brand", required: true, kind: "text", fallback: "brand" },
      { key: "procurementSlaDays", required: true, kind: "integer" },
      { key: "shippingFeeLocal", required: true, kind: "money" },
      { key: "shippingFeeZonal", required: true, kind: "money" },
      { key: "shippingFeeNational", required: true, kind: "money" },
    ],
    liveContract: "flipkart_v3",
  },
  meesho: {
    id: "meesho",
    family: "meesho",
    packs: ["IN"],
    regions: ["IN"],
    accountRefField: "supplierId",
    credentialFields: [ident("supplierId"), secret("apiKey")],
    attributes: [
      { key: "hsn", required: true, kind: "code", fallback: "hsnSac" },
      { key: "category", required: true, kind: "text", fallback: "category" },
    ],
    liveContract: "stub",
  },
  shopify: {
    id: "shopify",
    family: "shopify",
    packs: ["IN", "GLOBAL"],
    regions: ALL_REGIONS,
    accountRefField: "shopDomain",
    credentialFields: [{ key: "shopDomain", secret: false, pattern: HOST, maxLength: 200 }, secret("adminAccessToken")],
    attributes: [
      { key: "productType", required: false, kind: "text" },
      { key: "vendor", required: false, kind: "text", fallback: "brand" },
    ],
    liveContract: "shopify_admin",
  },
  woocommerce: {
    id: "woocommerce",
    family: "woocommerce",
    packs: ["IN", "GLOBAL"],
    regions: ALL_REGIONS,
    accountRefField: "storeUrl",
    credentialFields: [
      { key: "storeUrl", secret: false, pattern: HTTPS_URL, maxLength: 200 },
      secret("consumerKey"),
      secret("consumerSecret"),
    ],
    attributes: [{ key: "categoryId", required: false, kind: "integer" }],
    liveContract: "woocommerce_v3",
  },
  ebay: {
    id: "ebay",
    family: "ebay",
    packs: ["GLOBAL"],
    regions: ["US", "UK", "EU", "GLOBAL"],
    accountRefField: null,
    credentialFields: [secret("clientId"), secret("clientSecret"), secret("refreshToken")],
    attributes: [
      { key: "categoryId", required: true, kind: "code" },
      { key: "condition", required: true, kind: "code" },
    ],
    liveContract: "stub",
  },
  walmart: {
    id: "walmart",
    family: "walmart",
    packs: ["GLOBAL"],
    regions: ["US"],
    accountRefField: null,
    credentialFields: [secret("clientId"), secret("clientSecret")],
    attributes: [
      { key: "gtin", required: true, kind: "code", fallback: "barcode" },
      { key: "productType", required: true, kind: "text" },
    ],
    liveContract: "stub",
  },
  noon: {
    id: "noon",
    family: "noon",
    packs: ["GLOBAL"],
    regions: ["AE"],
    accountRefField: "partnerId",
    credentialFields: [ident("partnerId"), secret("apiKeyId"), secret("apiSecret")],
    attributes: [
      { key: "brand", required: true, kind: "text", fallback: "brand" },
      { key: "gtin", required: true, kind: "code", fallback: "barcode" },
    ],
    liveContract: "stub",
  },
  sandbox_simulator: {
    id: "sandbox_simulator",
    family: "sandbox_simulator",
    packs: ["IN", "GLOBAL"],
    regions: ALL_REGIONS,
    accountRefField: null,
    credentialFields: [],
    attributes: [],
    liveContract: "stub",
  },
};

export const CONNECTOR_IDS = Object.keys(CONNECTORS) as ConnectorId[];

export function isConnectorId(value: unknown): value is ConnectorId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(CONNECTORS, value);
}

const AMAZON_BY_REGION: Partial<Record<MarketplaceRegion, ConnectorId>> = {
  IN: "amazon_in",
  US: "amazon_na",
  UK: "amazon_uk",
  EU: "amazon_eu",
  AE: "amazon_ae",
};

/** (channel, region) as stored -> adapter id. Null for non-syncable rows (pos, unknown). */
export function connectorFor(channel: string, region: string): ConnectorId | null {
  if (channel === "amazon") return AMAZON_BY_REGION[region as MarketplaceRegion] ?? null;
  if (!isConnectorId(channel)) return null;
  const def = CONNECTORS[channel];
  return def.regions.includes(region as MarketplaceRegion) ? def.id : null;
}

export function connectorAllowsRegion(id: ConnectorId, region: MarketplaceRegion): boolean {
  return CONNECTORS[id].regions.includes(region);
}

export function connectorsForPack(pack: RegionPack): ConnectorDef[] {
  return CONNECTOR_IDS.filter((id) => id !== "sandbox_simulator" && CONNECTORS[id].packs.includes(pack)).map(
    (id) => CONNECTORS[id]
  );
}
