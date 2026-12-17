/**
 * Full-Stack Sandbox Simulator. Deterministic, no network, no credentials. Mirrors marketplace
 * behaviour closely enough to exercise the whole pipeline:
 *  - compliance issues come back as `validation_failed` ("Missing HSN Code", ...);
 *  - Amazon gated brands need `brandApproved: true` ("Brand Approval Required");
 *  - an external SKU containing `SBX-RATE-LIMIT` simulates a retryable 429,
 *    `SBX-DOWN` a retryable 503, `SBX-REJECT` a permanent rejection;
 *  - successful publishes return a stable listing id derived from connection + SKU.
 * Only used for `sandbox` connections; live connections never fall back to it.
 */
import { createHash } from "node:crypto";

import { checkListingCompliance } from "./compliance.ts";
import { CONNECTORS } from "./registry.ts";
import {
  adapterFailure,
  type AdapterResult,
  type ConnectorId,
  type InventoryPush,
  type ListingInput,
  type ListingRef,
  type ListingStatusResult,
  type MarketplaceAdapter,
  type MarketplaceRegion,
} from "./types.ts";

/** Brands that need category / brand approval on Amazon (simulated). */
const GATED_BRANDS = new Set(["apple", "samsung", "nike", "adidas", "sony", "lego", "puma", "dyson"]);

const PREFIX: Record<ConnectorId, string> = {
  amazon_in: "AMZ",
  amazon_na: "AMZ",
  amazon_uk: "AMZ",
  amazon_eu: "AMZ",
  amazon_ae: "AMZ",
  flipkart: "FK",
  meesho: "MSH",
  shopify: "SHOP",
  woocommerce: "WOO",
  ebay: "EBAY",
  walmart: "WMT",
  noon: "NOON",
  sandbox_simulator: "SIM",
};

export class SandboxMarketplaceAdapter implements MarketplaceAdapter {
  readonly mode = "sandbox" as const;
  readonly connectorId: ConnectorId;
  readonly region: MarketplaceRegion;
  private readonly connectionId: string;

  constructor(connectorId: ConnectorId, region: MarketplaceRegion, connectionId: string) {
    this.connectorId = connectorId;
    this.region = region;
    this.connectionId = connectionId;
  }

  private listingId(externalSku: string): string {
    const digest = createHash("sha256").update(`${this.connectionId}:${externalSku}`).digest("hex").slice(0, 12).toUpperCase();
    return `SBX-${PREFIX[this.connectorId]}-${digest}`;
  }

  private simulatedOutage(externalSku: string): AdapterResult<never> | null {
    if (externalSku.includes("SBX-RATE-LIMIT")) {
      return adapterFailure("rate_limited", "Sandbox: request throttled (429)", true, { httpStatus: 429 });
    }
    if (externalSku.includes("SBX-DOWN")) {
      return adapterFailure("marketplace_unavailable", "Sandbox: marketplace unavailable (503)", true, { httpStatus: 503 });
    }
    return null;
  }

  private validate(input: ListingInput): AdapterResult<ListingStatusResult> | null {
    const outage = this.simulatedOutage(input.externalSku);
    if (outage) return outage;
    const issues = checkListingCompliance(this.connectorId, input);
    if (CONNECTORS[this.connectorId].family === "amazon") {
      const brand = String(input.attributes.brand ?? input.product.brand ?? "").trim().toLowerCase();
      if (brand && GATED_BRANDS.has(brand) && input.attributes.brandApproved !== true) {
        issues.push({ code: "brand_approval_required", field: "brand", message: "Brand Approval Required" });
      }
    }
    if (input.externalSku.includes("SBX-REJECT")) {
      issues.push({ code: "listing_rejected", field: null, message: "Sandbox: listing rejected by marketplace policy" });
    }
    if (issues.length > 0) {
      return adapterFailure("validation_failed", issues.map((i) => i.message).join("; ").slice(0, 300), false, {
        httpStatus: 400,
        issues,
      });
    }
    return null;
  }

  async testConnection(): Promise<AdapterResult<{ accountRef: string | null }>> {
    return { ok: true, data: { accountRef: "sandbox" }, httpStatus: 200 };
  }

  async createListing(input: ListingInput): Promise<AdapterResult<ListingStatusResult>> {
    const invalid = this.validate(input);
    if (invalid) return invalid;
    return {
      ok: true,
      data: { externalListingId: input.externalListingId ?? this.listingId(input.externalSku), status: "live", issues: [] },
      httpStatus: 200,
    };
  }

  async updateListing(input: ListingInput): Promise<AdapterResult<ListingStatusResult>> {
    return this.createListing(input);
  }

  async deactivateListing(input: ListingRef): Promise<AdapterResult<ListingStatusResult>> {
    const outage = this.simulatedOutage(input.externalSku);
    if (outage) return outage;
    return {
      ok: true,
      data: { externalListingId: input.externalListingId ?? this.listingId(input.externalSku), status: "inactive", issues: [] },
      httpStatus: 200,
    };
  }

  async getListingStatus(input: ListingRef): Promise<AdapterResult<ListingStatusResult>> {
    return {
      ok: true,
      data: { externalListingId: input.externalListingId ?? this.listingId(input.externalSku), status: "live", issues: [] },
      httpStatus: 200,
    };
  }

  async pushInventory(input: InventoryPush): Promise<AdapterResult<{ acknowledgedQuantity: number }>> {
    const outage = this.simulatedOutage(input.externalSku);
    if (outage) return outage;
    if (!Number.isInteger(input.quantity) || input.quantity < 0) {
      return adapterFailure("validation_failed", "Quantity must be a non-negative integer", false, { httpStatus: 400 });
    }
    // Inventory echo: the simulator acknowledges exactly what was pushed.
    return { ok: true, data: { acknowledgedQuantity: input.quantity }, httpStatus: 200 };
  }

  async fetchOrders(): Promise<AdapterResult<{ orders: []; nextCursor: null }>> {
    return { ok: true, data: { orders: [], nextCursor: null }, httpStatus: 200 };
  }

  async updateFulfillment(): Promise<AdapterResult<{ accepted: boolean }>> {
    return { ok: true, data: { accepted: true }, httpStatus: 200 };
  }

  async fetchInvoices(): Promise<AdapterResult<[]>> {
    return { ok: true, data: [], httpStatus: 200 };
  }

  async fetchCreditNotes(): Promise<AdapterResult<[]>> {
    return { ok: true, data: [], httpStatus: 200 };
  }

  async handleWebhook(): Promise<AdapterResult<[]>> {
    return { ok: true, data: [], httpStatus: 200 };
  }
}
