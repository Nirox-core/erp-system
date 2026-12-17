/**
 * Flipkart Seller API v3 request builders (no network here).
 *  - Listing Management: POST /listings/v3 (create), POST /listings/v3/update (MRP, selling
 *    price, HSN, procurement SLA, local / zonal / national shipping fees, location stock,
 *    ACTIVE / INACTIVE), POST /listings/v3/update/inventory, GET /listings/v3/{skuIds}.
 *  - Shipments: GET /v3/shipments/{shipmentIds}/invoices (Phase 5A invoice ingestion).
 * KNOWN BOUNDARY: field names follow the v3 docs as of Phase 4 and must be re-verified against
 * the Flipkart sandbox before live credentials are enabled.
 */
import type { InventoryPush, ListingInput, ListingRef } from "../types.ts";

import type { LiveRequest } from "./transport.ts";

export const FLIPKART_API_BASE = "https://api.flipkart.net/sellers";

type FlipkartCtx = { locationId: string };

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : null;
}

export function buildFlipkartListing(
  input: ListingInput,
  ctx: FlipkartCtx,
  status: "ACTIVE" | "INACTIVE",
  inventory: number
): Record<string, unknown> {
  const a = input.attributes;
  return {
    [input.externalSku]: {
      product_id: str(a.fsn),
      price: {
        mrp: input.mrp === null ? null : Number(input.mrp),
        selling_price: input.sellingPrice === null ? null : Number(input.sellingPrice),
        currency: input.currency ?? "INR",
      },
      tax: { hsn: str(a.hsn) ?? input.product.hsnSac, tax_code: input.product.taxCode },
      listing_status: status,
      shipping_fees: {
        local: Number(str(a.shippingFeeLocal) ?? "0"),
        zonal: Number(str(a.shippingFeeZonal) ?? "0"),
        national: Number(str(a.shippingFeeNational) ?? "0"),
        currency: input.currency ?? "INR",
      },
      fulfillment_profile: "NON_FBF",
      fulfillment: {
        dispatch_sla: Number(str(a.procurementSlaDays) ?? "1"),
        shipping_provider: "FLIPKART",
        procurement_type: "REGULAR",
      },
      locations: [{ id: ctx.locationId, status: "ENABLED", inventory }],
    },
  };
}

export function buildFlipkartCreate(input: ListingInput, ctx: FlipkartCtx): LiveRequest {
  return { method: "POST", url: `${FLIPKART_API_BASE}/listings/v3`, body: buildFlipkartListing(input, ctx, "ACTIVE", 0) };
}

export function buildFlipkartUpdate(input: ListingInput, ctx: FlipkartCtx, status: "ACTIVE" | "INACTIVE" = "ACTIVE"): LiveRequest {
  return { method: "POST", url: `${FLIPKART_API_BASE}/listings/v3/update`, body: buildFlipkartListing(input, ctx, status, 0) };
}

export function buildFlipkartDeactivate(ref: ListingRef): LiveRequest {
  return {
    method: "POST",
    url: `${FLIPKART_API_BASE}/listings/v3/update`,
    body: { [ref.externalSku]: { product_id: str(ref.attributes?.fsn), listing_status: "INACTIVE" } },
  };
}

export function buildFlipkartInventory(push: InventoryPush, ctx: FlipkartCtx): LiveRequest {
  return {
    method: "POST",
    url: `${FLIPKART_API_BASE}/listings/v3/update/inventory`,
    body: {
      [push.externalSku]: {
        product_id: str(push.attributes?.fsn),
        locations: [{ id: ctx.locationId, inventory: push.quantity }],
      },
    },
  };
}

export function buildFlipkartGetListings(skus: string[]): LiveRequest {
  if (skus.length === 0 || skus.length > 10) throw new RangeError("Flipkart listing lookup takes 1-10 SKUs");
  return { method: "GET", url: `${FLIPKART_API_BASE}/listings/v3/${skus.map(encodeURIComponent).join(",")}`, body: null };
}

export function buildFlipkartShipmentInvoices(shipmentIds: string[]): LiveRequest {
  if (shipmentIds.length === 0 || shipmentIds.length > 100) throw new RangeError("Invoice lookup takes 1-100 shipments");
  return {
    method: "GET",
    url: `${FLIPKART_API_BASE}/v3/shipments/${shipmentIds.map(encodeURIComponent).join(",")}/invoices`,
    body: null,
  };
}
