/**
 * Amazon Selling Partner API request builders (no network here).
 *  - Listings Items API 2021-08-01: putListingsItem / patchListingsItem / deleteListingsItem /
 *    getListingsItem (summaries + issues).
 *  - Product Type Definitions API 2020-09-01: getDefinitionsProductType (requirements=LISTING).
 *  - Bulk updates: JSON_LISTINGS_FEED (header + messages with PATCH / UPDATE operations).
 *    Legacy XML / flat-file feeds are intentionally not supported.
 *  - Orders API v0: getOrders (Phase 5A consumes it).
 */
import type { ConnectorId, ListingInput } from "../types.ts";

import type { LiveRequest } from "./transport.ts";

export const SP_API_ENDPOINTS = {
  na: "https://sellingpartnerapi-na.amazon.com",
  eu: "https://sellingpartnerapi-eu.amazon.com",
} as const;

/** Default marketplace per connector (EU defaults to amazon.de; override via `marketplaceId`). */
export type AmazonConnectorId = Extract<ConnectorId, `amazon_${string}`>;

export const AMAZON_MARKETPLACE_IDS: Record<AmazonConnectorId, string> = {
  amazon_in: "A21TJRUUN4KGV",
  amazon_na: "ATVPDKIKX0DER",
  amazon_uk: "A1F83G8C2ARO7P",
  amazon_eu: "A1PA6795UKMFR9",
  amazon_ae: "A2VIGQ35RCS4UG",
};

export const AMAZON_EU_MARKETPLACE_IDS = new Set([
  "A1PA6795UKMFR9", // DE
  "A13V1IB3VIYZZH", // FR
  "APJ6JRA9NG5V4", // IT
  "A1RKKUPIHCS9HS", // ES
  "A1805IZSGTT6HS", // NL
  "A2NODRKZP88ZB9", // SE
  "A1C3SOZRARQ6R3", // PL
  "AMEN7PMS3EDWL", // BE
]);

export function amazonEndpoint(connector: AmazonConnectorId): string {
  return connector === "amazon_na" ? SP_API_ENDPOINTS.na : SP_API_ENDPOINTS.eu;
}

export function amazonMarketplaceId(connector: AmazonConnectorId, attributes: Record<string, unknown>): string {
  const override = attributes.marketplaceId;
  if (connector === "amazon_eu" && typeof override === "string" && AMAZON_EU_MARKETPLACE_IDS.has(override)) {
    return override;
  }
  return AMAZON_MARKETPLACE_IDS[connector];
}

function itemPath(sellerId: string, sku: string): string {
  return `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`;
}

/** Decimal string -> JSON number at the API boundary only (no arithmetic). */
function money(value: string): number {
  return Number(value);
}

export function buildAmazonListingAttributes(input: ListingInput, marketplaceId: string): Record<string, unknown> {
  const attrs: Record<string, unknown> = {
    item_name: [{ value: input.title, language_tag: "en_US", marketplace_id: marketplaceId }],
    condition_type: [{ value: String(input.attributes.condition ?? "new_new"), marketplace_id: marketplaceId }],
  };
  // Unknown stock is left out; it is never sent as 0.
  if (typeof input.quantity === "number") attrs.fulfillment_availability = [{ fulfillment_channel_code: "DEFAULT", quantity: input.quantity }];
  const brand = (input.attributes.brand as string | undefined) ?? input.product.brand;
  if (brand) attrs.brand = [{ value: brand, marketplace_id: marketplaceId }];
  if (input.sellingPrice && input.currency) {
    attrs.purchasable_offer = [
      {
        currency: input.currency,
        our_price: [{ schedule: [{ value_with_tax: money(input.sellingPrice) }] }],
        marketplace_id: marketplaceId,
      },
    ];
  }
  if (input.mrp && input.currency) {
    attrs.list_price = [{ currency: input.currency, value: money(input.mrp), marketplace_id: marketplaceId }];
  }
  const hsn = (input.attributes.hsn as string | undefined) ?? input.product.hsnSac;
  if (hsn) attrs.external_product_information = [{ entity: "HSN Code", value: hsn, marketplace_id: marketplaceId }];
  if (input.product.barcode && input.product.barcodeType && /^(ean13|upc_a|ean8)$/.test(input.product.barcodeType)) {
    attrs.externally_assigned_product_identifier = [
      { type: input.product.barcodeType.startsWith("upc") ? "upc" : "ean", value: input.product.barcode, marketplace_id: marketplaceId },
    ];
  }
  return attrs;
}

export function buildPutListingsItem(
  connector: AmazonConnectorId,
  sellerId: string,
  input: ListingInput
): LiveRequest {
  const marketplaceId = amazonMarketplaceId(connector, input.attributes);
  return {
    method: "PUT",
    url: `${amazonEndpoint(connector)}${itemPath(sellerId, input.externalSku)}?marketplaceIds=${marketplaceId}&issueLocale=en_US`,
    body: {
      productType: String(input.attributes.productType ?? "PRODUCT"),
      requirements: "LISTING",
      attributes: buildAmazonListingAttributes(input, marketplaceId),
    },
  };
}

/** Edit of an existing item. PUT replaces the whole item, stock included, so an edit patches only what it carries. */
export function buildPatchListingsItem(connector: AmazonConnectorId, sellerId: string, input: ListingInput): LiveRequest {
  const marketplaceId = amazonMarketplaceId(connector, input.attributes);
  const attributes = buildAmazonListingAttributes({ ...input, quantity: null }, marketplaceId);
  return {
    method: "PATCH",
    url: `${amazonEndpoint(connector)}${itemPath(sellerId, input.externalSku)}?marketplaceIds=${marketplaceId}&issueLocale=en_US`,
    body: {
      productType: String(input.attributes.productType ?? "PRODUCT"),
      patches: Object.entries(attributes).map(([name, value]) => ({ op: "replace", path: `/attributes/${name}`, value })),
    },
  };
}

export function buildPatchInventory(
  connector: AmazonConnectorId,
  sellerId: string,
  sku: string,
  productType: string,
  quantity: number,
  marketplaceId: string
): LiveRequest {
  return {
    method: "PATCH",
    url: `${amazonEndpoint(connector)}${itemPath(sellerId, sku)}?marketplaceIds=${marketplaceId}`,
    body: {
      productType,
      patches: [
        {
          op: "replace",
          path: "/attributes/fulfillment_availability",
          value: [{ fulfillment_channel_code: "DEFAULT", quantity }],
        },
      ],
    },
  };
}

export function buildDeleteListingsItem(connector: AmazonConnectorId, sellerId: string, sku: string, marketplaceId: string): LiveRequest {
  return { method: "DELETE", url: `${amazonEndpoint(connector)}${itemPath(sellerId, sku)}?marketplaceIds=${marketplaceId}`, body: null };
}

export function buildGetListingsItem(connector: AmazonConnectorId, sellerId: string, sku: string, marketplaceId: string): LiveRequest {
  return {
    method: "GET",
    url: `${amazonEndpoint(connector)}${itemPath(sellerId, sku)}?marketplaceIds=${marketplaceId}&includedData=summaries,issues`,
    body: null,
  };
}

export function buildGetProductTypeDefinition(connector: AmazonConnectorId, productType: string, marketplaceId: string): LiveRequest {
  return {
    method: "GET",
    url: `${amazonEndpoint(connector)}/definitions/2020-09-01/productTypes/${encodeURIComponent(productType)}?marketplaceIds=${marketplaceId}&requirements=LISTING&locale=DEFAULT`,
    body: null,
  };
}

export function buildGetOrders(connector: AmazonConnectorId, marketplaceId: string, lastUpdatedAfter: string, nextToken?: string | null): LiveRequest {
  const params = new URLSearchParams({ MarketplaceIds: marketplaceId, LastUpdatedAfter: lastUpdatedAfter });
  if (nextToken) params.set("NextToken", nextToken);
  return { method: "GET", url: `${amazonEndpoint(connector)}/orders/v0/orders?${params.toString()}`, body: null };
}

export type JsonListingsFeedMessage =
  | { sku: string; operationType: "PATCH"; productType: string; quantity: number }
  | { sku: string; operationType: "DELETE" };

/** JSON_LISTINGS_FEED document (uploaded via the Feeds API createFeedDocument + createFeed). */
export function buildJsonListingsFeed(sellerId: string, messages: JsonListingsFeedMessage[]): Record<string, unknown> {
  if (messages.length === 0 || messages.length > 10_000) {
    throw new RangeError("JSON_LISTINGS_FEED needs 1-10,000 messages");
  }
  return {
    header: { sellerId, version: "2.0", issueLocale: "en_US" },
    messages: messages.map((m, i) =>
      m.operationType === "DELETE"
        ? { messageId: i + 1, sku: m.sku, operationType: "DELETE" }
        : {
            messageId: i + 1,
            sku: m.sku,
            operationType: "PATCH",
            productType: m.productType,
            patches: [
              {
                op: "replace",
                path: "/attributes/fulfillment_availability",
                value: [{ fulfillment_channel_code: "DEFAULT", quantity: m.quantity }],
              },
            ],
          }
    ),
  };
}
