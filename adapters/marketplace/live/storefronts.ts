/**
 * Shopify Admin GraphQL and WooCommerce REST v3 request builders (no network here).
 * The shop domain / store URL come from the connection's non-secret account reference; the
 * access token / consumer secret are added by the transport from `LiveAuth`.
 */
import type { InventoryPush, ListingInput, ListingRef } from "../types.ts";

import type { LiveRequest } from "./transport.ts";

export const SHOPIFY_API_VERSION = "2025-01";

function shopifyUrl(shopDomain: string): string {
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) {
    throw new RangeError("Shopify domain must be <shop>.myshopify.com");
  }
  return `https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
}

export function buildShopifyProductSet(shopDomain: string, input: ListingInput, status: "ACTIVE" | "DRAFT" = "ACTIVE"): LiveRequest {
  return {
    method: "POST",
    url: shopifyUrl(shopDomain),
    body: {
      query:
        "mutation productSet($input: ProductSetInput!) { productSet(synchronous: true, input: $input) { product { id status } userErrors { field message code } } }",
      variables: {
        input: {
          title: input.title,
          status,
          vendor: (input.attributes.vendor as string | undefined) ?? input.product.brand ?? undefined,
          productType: (input.attributes.productType as string | undefined) ?? undefined,
          productOptions: [{ name: "Title", values: [{ name: "Default Title" }] }],
          variants: [
            {
              optionValues: [{ optionName: "Title", name: "Default Title" }],
              sku: input.externalSku,
              price: input.sellingPrice ?? undefined,
              compareAtPrice: input.mrp ?? undefined,
              barcode: input.product.barcode ?? undefined,
            },
          ],
        },
      },
    },
  };
}

export function buildShopifyDeactivate(shopDomain: string, ref: ListingRef): LiveRequest {
  return {
    method: "POST",
    url: shopifyUrl(shopDomain),
    body: {
      query: "mutation productUpdate($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id status } userErrors { field message } } }",
      variables: { product: { id: ref.externalListingId, status: "DRAFT" } },
    },
  };
}

/** Needs the inventory item + location ids recorded on the listing attributes at publish time. */
export function buildShopifyInventorySet(shopDomain: string, push: InventoryPush): LiveRequest | null {
  const inventoryItemId = push.attributes?.shopifyInventoryItemId;
  const locationId = push.attributes?.shopifyLocationId;
  if (typeof inventoryItemId !== "string" || typeof locationId !== "string") return null;
  return {
    method: "POST",
    url: shopifyUrl(shopDomain),
    body: {
      query:
        "mutation inventorySetQuantities($input: InventorySetQuantitiesInput!) { inventorySetQuantities(input: $input) { userErrors { field message } } }",
      variables: {
        input: {
          name: "available",
          reason: "correction",
          ignoreCompareQuantity: true,
          quantities: [{ inventoryItemId, locationId, quantity: push.quantity }],
        },
      },
    },
  };
}

function wooBase(storeUrl: string): string {
  const url = new URL(storeUrl);
  if (url.protocol !== "https:") throw new RangeError("WooCommerce store URL must be https");
  return `${url.origin}${url.pathname.replace(/\/$/, "")}/wp-json/wc/v3`;
}

export function buildWooCreate(storeUrl: string, input: ListingInput): LiveRequest {
  return {
    method: "POST",
    url: `${wooBase(storeUrl)}/products`,
    body: {
      name: input.title,
      type: "simple",
      status: "publish",
      sku: input.externalSku,
      regular_price: input.mrp ?? input.sellingPrice ?? undefined,
      sale_price: input.mrp && input.sellingPrice && input.mrp !== input.sellingPrice ? input.sellingPrice : undefined,
      // Unknown stock (a service, or an uncapped untracked SKU) is not managed; it is never sent as 0.
      manage_stock: typeof input.quantity === "number",
      stock_quantity: input.quantity ?? undefined,
      categories: typeof input.attributes.categoryId === "number" ? [{ id: input.attributes.categoryId }] : undefined,
    },
  };
}

export function buildWooUpdate(storeUrl: string, productId: string, body: Record<string, unknown>): LiveRequest {
  if (!/^\d{1,20}$/.test(productId)) throw new RangeError("WooCommerce product id must be numeric");
  return { method: "PUT", url: `${wooBase(storeUrl)}/products/${productId}`, body };
}
