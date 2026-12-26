/**
 * Live adapter: builds the marketplace request with the connector's builder, then hands it to
 * a transport. Fails closed: missing credential fields, unsupported operations, and the
 * Phase 4 disabled transport all return typed, non-retryable errors (never simulated success).
 */
import { CONNECTORS } from "../registry.ts";
import {
  adapterFailure,
  type AdapterResult,
  type ChannelDocument,
  type ConnectorId,
  type InventoryPush,
  type ListingInput,
  type ListingRef,
  type ListingStatusResult,
  type MarketplaceAdapter,
  type MarketplaceRegion,
  type ValidationIssue,
} from "../types.ts";

import {
  amazonMarketplaceId,
  buildDeleteListingsItem,
  buildGetListingsItem,
  buildPatchInventory,
  buildPatchListingsItem,
  buildPutListingsItem,
  type AmazonConnectorId,
} from "./amazon.ts";
import {
  buildFlipkartCreate,
  buildFlipkartDeactivate,
  buildFlipkartGetListings,
  buildFlipkartInventory,
  buildFlipkartShipmentInvoices,
  buildFlipkartUpdate,
  parseFlipkartInvoices,
} from "./flipkart.ts";
import { issuesFrom, readListingStatus, readWriteResponse } from "./response.ts";
import { buildShopifyDeactivate, buildShopifyInventorySet, buildShopifyProductSet, buildWooCreate, buildWooUpdate } from "./storefronts.ts";
import { LiveNotEnabledError, type LiveAuth, type LiveRequest, type LiveResponse, type LiveTransport } from "./transport.ts";

type Builder = {
  createListing(input: ListingInput): LiveRequest | null;
  updateListing(input: ListingInput): LiveRequest | null;
  deactivateListing(ref: ListingRef): LiveRequest | null;
  getListingStatus(ref: ListingRef): LiveRequest | null;
  pushInventory(push: InventoryPush): LiveRequest | null;
};

const NONE: Builder = {
  createListing: () => null,
  updateListing: () => null,
  deactivateListing: () => null,
  getListingStatus: () => null,
  pushInventory: () => null,
};

function builderFor(connectorId: ConnectorId, auth: LiveAuth): Builder {
  const def = CONNECTORS[connectorId];
  switch (def.liveContract) {
    case "sp_api": {
      const id = connectorId as AmazonConnectorId;
      const sellerId = auth.sellerId;
      const mkt = (attrs: Record<string, unknown> | undefined) => amazonMarketplaceId(id, attrs ?? {});
      const productType = (attrs: Record<string, unknown> | undefined) => String(attrs?.productType ?? "PRODUCT");
      return {
        createListing: (input) => buildPutListingsItem(id, sellerId, input),
        updateListing: (input) => buildPatchListingsItem(id, sellerId, input),
        deactivateListing: (ref) => buildDeleteListingsItem(id, sellerId, ref.externalSku, mkt(ref.attributes)),
        getListingStatus: (ref) => buildGetListingsItem(id, sellerId, ref.externalSku, mkt(ref.attributes)),
        pushInventory: (push) =>
          buildPatchInventory(id, sellerId, push.externalSku, productType(push.attributes), push.quantity, mkt(push.attributes)),
      };
    }
    case "flipkart_v3": {
      const ctx = { locationId: auth.locationId };
      return {
        createListing: (input) => buildFlipkartCreate(input, ctx),
        updateListing: (input) => buildFlipkartUpdate(input),
        deactivateListing: (ref) => buildFlipkartDeactivate(ref),
        getListingStatus: (ref) => buildFlipkartGetListings([ref.externalSku]),
        pushInventory: (push) => buildFlipkartInventory(push, ctx),
      };
    }
    case "shopify_admin": {
      const shop = auth.shopDomain;
      return {
        createListing: (input) => buildShopifyProductSet(shop, input),
        updateListing: (input) => buildShopifyProductSet(shop, input),
        deactivateListing: (ref) => (ref.externalListingId ? buildShopifyDeactivate(shop, ref) : null),
        getListingStatus: () => null,
        pushInventory: (push) => buildShopifyInventorySet(shop, push),
      };
    }
    case "woocommerce_v3": {
      const store = auth.storeUrl;
      return {
        createListing: (input) => buildWooCreate(store, input),
        updateListing: (input) =>
          input.externalListingId ? buildWooUpdate(store, input.externalListingId, { name: input.title, regular_price: input.mrp ?? input.sellingPrice }) : null,
        deactivateListing: (ref) => (ref.externalListingId ? buildWooUpdate(store, ref.externalListingId, { status: "draft" }) : null),
        getListingStatus: () => null,
        pushInventory: (push) =>
          push.externalListingId ? buildWooUpdate(store, push.externalListingId, { manage_stock: true, stock_quantity: push.quantity }) : null,
      };
    }
    default:
      return NONE;
  }
}

function mapHttpFailure(res: LiveResponse): AdapterResult<never> {
  const status = res.status;
  if (status === 401 || status === 403) return adapterFailure("credentials_invalid", "Marketplace rejected the stored keys", false, { httpStatus: status });
  if (status === 404) return adapterFailure("not_found", "Listing not found on the marketplace", false, { httpStatus: status });
  if (status === 429) return adapterFailure("rate_limited", "Marketplace rate limit reached", true, { httpStatus: status });
  if (status >= 500) return adapterFailure("marketplace_unavailable", "Marketplace temporarily unavailable", true, { httpStatus: status });
  const body = res.body !== null && typeof res.body === "object" ? (res.body as { errors?: unknown; code?: unknown; message?: unknown }) : null;
  // WooCommerce answers { code, message } without a list.
  return refused(issuesFrom(body?.errors ?? (body?.message ? [{ code: body.code, message: body.message }] : [])), "Marketplace rejected the request", status);
}

function refused(issues: ValidationIssue[], fallback: string, httpStatus: number): AdapterResult<never> {
  const message = issues.map((i) => i.message).join("; ") || fallback;
  return adapterFailure("validation_failed", message, false, { httpStatus, ...(issues.length ? { issues } : {}) });
}

/** Marketplace text can echo what was sent: no value of this connection's keys leaves the adapter. */
function withoutKeys<T>(result: AdapterResult<T>, auth: LiveAuth): AdapterResult<T> {
  if (result.ok) return result;
  const secrets = Object.values(auth).filter((v) => typeof v === "string" && v.length >= 6);
  const clean = (s: string) => secrets.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), s);
  const { message, issues } = result.error;
  return {
    ok: false,
    error: {
      ...result.error,
      // Cut after cleaning: a key cut in half would no longer be recognised.
      message: clean(message).slice(0, 300),
      ...(issues ? { issues: issues.map((i) => ({ code: clean(i.code), field: i.field && clean(i.field), message: clean(i.message) })) } : {}),
    },
  };
}

export class LiveMarketplaceAdapter implements MarketplaceAdapter {
  readonly mode = "live" as const;
  readonly connectorId: ConnectorId;
  readonly region: MarketplaceRegion;
  private readonly auth: LiveAuth;
  private readonly transport: LiveTransport;

  constructor(connectorId: ConnectorId, region: MarketplaceRegion, auth: LiveAuth, transport: LiveTransport) {
    this.connectorId = connectorId;
    this.region = region;
    this.auth = auth;
    this.transport = transport;
  }

  private missingCredentials(): AdapterResult<never> | null {
    const def = CONNECTORS[this.connectorId];
    const missing = def.credentialFields.some((f) => typeof this.auth[f.key] !== "string" || this.auth[f.key] === "");
    return missing ? adapterFailure("credentials_missing", "Channel keys are incomplete; reconnect the channel", false) : null;
  }

  private async send<T>(request: LiveRequest | null, onOk: (res: LiveResponse) => AdapterResult<T>): Promise<AdapterResult<T>> {
    const missing = this.missingCredentials();
    if (missing) return missing;
    if (!request) return adapterFailure("not_supported", "Operation not supported for this channel yet", false);
    try {
      const res = await this.transport.send(request, this.auth);
      if (res.status >= 200 && res.status < 300) return withoutKeys(onOk(res), this.auth);
      return withoutKeys(mapHttpFailure(res), this.auth);
    } catch (err) {
      if (err instanceof LiveNotEnabledError) {
        return adapterFailure("live_not_enabled", "Live marketplace calls are not enabled yet", false);
      }
      // Network / TLS failure: retry with backoff. The error text is not forwarded (it may echo URLs).
      return adapterFailure("marketplace_unavailable", "Marketplace request failed", true);
    }
  }

  /** A 2xx counts only when the body confirms the change for this SKU. */
  private confirm<T>(res: LiveResponse, externalSku: string, data: T): AdapterResult<T> {
    const verdict = readWriteResponse(CONNECTORS[this.connectorId].liveContract, res.body, externalSku);
    if (verdict.kind === "accepted") return { ok: true, data, httpStatus: res.status };
    if (verdict.kind === "rejected") return refused(verdict.issues, "Marketplace rejected the listing", res.status);
    if (verdict.kind === "throttled") return adapterFailure("rate_limited", "Marketplace rate limit reached", true, { httpStatus: res.status });
    return adapterFailure("adapter_error", "The marketplace did not confirm the change", false, { httpStatus: res.status });
  }

  private wrap(input: ListingRef, fn: (b: Builder) => LiveRequest | null, status: "live" | "inactive" | null) {
    let request: LiveRequest | null;
    try {
      request = fn(builderFor(this.connectorId, this.auth));
    } catch (err) {
      const message = err instanceof RangeError ? err.message : "Listing data could not be mapped";
      return Promise.resolve(adapterFailure("validation_failed", message, false));
    }
    const externalListingId = input.externalListingId ?? input.externalSku;
    return this.send<ListingStatusResult>(request, (res) => {
      if (status !== null) return this.confirm(res, input.externalSku, { externalListingId, status, issues: [] });
      const found = readListingStatus(CONNECTORS[this.connectorId].liveContract, res.body, input.externalSku);
      return { ok: true, data: { externalListingId, status: found, issues: [] }, httpStatus: res.status };
    });
  }

  async testConnection(): Promise<AdapterResult<{ accountRef: string | null }>> {
    const missing = this.missingCredentials();
    if (missing) return missing;
    const def = CONNECTORS[this.connectorId];
    // Token exchange / account probe belongs to the transport; with none wired this fails closed.
    return this.send({ method: "GET", url: `probe:${def.id}`, body: null }, (res) => ({
      ok: true,
      data: { accountRef: def.accountRefField ? this.auth[def.accountRefField] ?? null : null },
      httpStatus: res.status,
    }));
  }

  createListing(input: ListingInput) {
    return this.wrap(input, (b) => b.createListing(input), "live");
  }

  updateListing(input: ListingInput) {
    return this.wrap(input, (b) => b.updateListing(input), "live");
  }

  async deactivateListing(ref: ListingRef): Promise<AdapterResult<ListingStatusResult>> {
    const result = await this.wrap(ref, (b) => b.deactivateListing(ref), "inactive");
    // Already removed at the marketplace (its own panel): it is down, which is what was asked. It can then be published again.
    if (!result.ok && result.error.code === "not_found") {
      return { ok: true, data: { externalListingId: ref.externalListingId ?? ref.externalSku, status: "inactive", issues: [] }, httpStatus: 404 };
    }
    return result;
  }

  getListingStatus(ref: ListingRef) {
    return this.wrap(ref, (b) => b.getListingStatus(ref), null);
  }

  async pushInventory(push: InventoryPush): Promise<AdapterResult<{ acknowledgedQuantity: number }>> {
    let request: LiveRequest | null;
    try {
      request = builderFor(this.connectorId, this.auth).pushInventory(push);
    } catch {
      return adapterFailure("validation_failed", "Inventory update could not be mapped", false);
    }
    return this.send(request, (res) => this.confirm(res, push.externalSku, { acknowledgedQuantity: push.quantity }));
  }

  // KNOWN BOUNDARY: live order / document transports are verified against each marketplace
  // sandbox before MARKETPLACE_LIVE_ENABLED; until then these fail closed with typed errors.
  async fetchOrders() {
    return adapterFailure("not_supported", "Live order import is not enabled for this channel yet", false);
  }

  async updateFulfillment() {
    return adapterFailure("not_supported", "Live fulfilment updates are not enabled for this channel yet", false);
  }

  async fetchShippingLabel() {
    return adapterFailure("not_supported", "Live marketplace labels are not enabled for this channel yet", false);
  }

  async fetchInvoices(input: { externalOrderIds: string[] }): Promise<AdapterResult<ChannelDocument[]>> {
    if (CONNECTORS[this.connectorId].liveContract !== "flipkart_v3") {
      return adapterFailure("not_supported", "Live invoice import is not enabled for this channel yet", false);
    }
    let request: LiveRequest;
    try {
      // Flipkart keys shipments, not orders: the ERP stores the shipment id as external_order_id.
      request = buildFlipkartShipmentInvoices(input.externalOrderIds);
    } catch (err) {
      return adapterFailure("validation_failed", err instanceof RangeError ? err.message : "Invalid shipment ids", false);
    }
    return this.send(request, (res) => ({ ok: true, data: parseFlipkartInvoices(res.body), httpStatus: res.status }));
  }

  async fetchCreditNotes() {
    return adapterFailure("not_supported", "Live credit note import is not enabled for this channel yet", false);
  }

  async handleWebhook() {
    return adapterFailure("not_supported", "Marketplace webhooks ship in Phase 5A", false);
  }
}
