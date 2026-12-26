/**
 * Phase 4: region-tagged marketplace adapter contract.
 *
 * Pure types (no server-only imports) so the sandbox simulator, payload builders, and unit tests
 * can load this file directly. Adapters never receive cost prices, margins, or buyer PII, and
 * never see more than one connection's decrypted credentials.
 */
export type MarketplaceRegion = "IN" | "US" | "UK" | "EU" | "AE" | "GLOBAL";

/** Region pack offered at connect time (India pack vs. Global pack). */
export type RegionPack = "IN" | "GLOBAL";

/** Value stored in `channel_connections.channel`. */
export type ChannelFamily =
  | "amazon"
  | "flipkart"
  | "meesho"
  | "shopify"
  | "woocommerce"
  | "ebay"
  | "walmart"
  | "noon"
  | "sandbox_simulator";

/** Adapter implementation id: the family plus, for Amazon, the SP-API marketplace region. */
export type ConnectorId =
  | "amazon_in"
  | "amazon_na"
  | "amazon_uk"
  | "amazon_eu"
  | "amazon_ae"
  | "flipkart"
  | "meesho"
  | "shopify"
  | "woocommerce"
  | "ebay"
  | "walmart"
  | "noon"
  | "sandbox_simulator";

export type AdapterMode = "sandbox" | "live";

export type AdapterErrorCode =
  | "validation_failed"
  | "credentials_missing"
  | "credentials_invalid"
  | "live_not_enabled"
  | "rate_limited"
  | "marketplace_unavailable"
  | "not_found"
  | "not_supported"
  | "adapter_error";

/** Actionable marketplace validation issue (e.g. code `missing_hsn`, message "Missing HSN Code"). */
export type ValidationIssue = { code: string; field: string | null; message: string };

export type AdapterError = {
  code: AdapterErrorCode;
  /** Safe for sync_logs / UI: never contains credentials, tokens, or buyer PII. */
  message: string;
  retryable: boolean;
  httpStatus?: number;
  issues?: ValidationIssue[];
};

export type AdapterResult<T> = { ok: true; data: T; httpStatus?: number } | { ok: false; error: AdapterError };

/** Catalog fields an adapter may send. Decimal values are strings (NUMERIC(14,4)); no cost. */
export type ListingProduct = {
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  barcode: string | null;
  barcodeType: string | null;
  hsnSac: string | null;
  taxCode: string | null;
  uom: string;
  mrp: string | null;
  sellingPrice: string | null;
  weightKg: string | null;
  lengthCm: string | null;
  widthCm: string | null;
  heightCm: string | null;
};

export type ListingInput = {
  externalSku: string;
  externalListingId: string | null;
  title: string;
  /** Effective prices (listing override, else catalog). */
  sellingPrice: string | null;
  mrp: string | null;
  currency: string | null;
  /** Channel-specific compliance attributes (validated per connector). */
  attributes: Record<string, unknown>;
  /**
   * Sellable units for a new listing (computePushQuantity). Null / absent = not known: builders then leave stock out or
   * refuse, never send 0. Updates ignore it: stock of an existing listing changes only through `pushInventory`.
   */
  quantity?: number | null;
  product: ListingProduct;
};

export type ListingRef = {
  externalSku: string;
  externalListingId: string | null;
  /** Listing attributes some APIs need on every call (Amazon productType, Flipkart FSN). */
  attributes?: Record<string, unknown>;
};

export type ListingStatusResult = {
  externalListingId: string;
  status: "live" | "inactive" | "rejected" | "pending";
  issues: ValidationIssue[];
};

export type InventoryPush = ListingRef & { quantity: number };

export type FulfillmentUpdate = {
  externalOrderId: string;
  carrier: string;
  trackingNumber: string;
  /** Branded buyer tracking page; null when the deployment has no public base URL. */
  trackingUrl: string | null;
  shippedAt: string;
};

/** Normalised ERP status (marketplace-specific status kept in `externalStatus`). */
export type ChannelOrderStatus = "pending" | "confirmed" | "packed" | "shipped" | "delivered" | "cancelled" | "return_rto";

/** Marketplace line as charged to the buyer. Decimal strings; tax as reported by the channel. */
export type ChannelOrderLine = {
  externalLineId: string;
  externalSku: string;
  name: string | null;
  quantity: string;
  unitPrice: string;
  taxRate: string | null;
  taxAmount: string | null;
  lineTotal: string;
};

/**
 * One marketplace order. Buyer PII is limited to a display name and a city/region/postcode
 * level address (enough for GST place of supply and dispatch, nothing more).
 */
export type ChannelOrder = {
  externalOrderId: string;
  status: ChannelOrderStatus;
  externalStatus: string | null;
  placedAt: string;
  slaDueAt: string | null;
  currency: string;
  paymentType: "prepaid" | "cod";
  customerName: string | null;
  shippingAddress: { city?: string; region?: string; postalCode?: string; countryCode?: string } | null;
  lines: ChannelOrderLine[];
  totals: { shippingTotal?: string; discountTotal?: string; grandTotal?: string };
};

/** @deprecated Phase 4 name; Phase 5A returns full orders. */
export type ChannelOrderSummary = ChannelOrder;

/**
 * GST the channel charged, as printed on its document. Verified again by app.marketplace_tax_lines: lines that do not add
 * up are not stored and the document stays out of GSTR-1.
 */
export type ChannelDocumentTax = {
  regime: "IN_GST";
  supplyType: "intra_state" | "inter_state" | "export";
  /** GST state code of the place of supply; null for exports. */
  placeOfSupply: string | null;
  sellerGstin: string | null;
  /** Seller's state code when the document shows no seller GSTIN. */
  sellerState: string | null;
  buyerGstin: string | null;
  /** Business buyers only. */
  buyerName: string | null;
};

export type ChannelDocumentLine = {
  externalLineId: string | null;
  externalSku: string | null;
  description: string;
  hsnSac: string | null;
  uom: string | null;
  quantity: string;
  unitPrice: string;
  discount: string;
  taxableValue: string;
  /** Total GST percentage ("18"), whatever the split. */
  taxRate: string;
  taxCategory: "taxable" | "nil_rated" | "exempt" | "non_gst";
  cgstAmount: string;
  sgstAmount: string;
  igstAmount: string;
  lineTotal: string;
};

/** The mock order a sandbox document belongs to. Never set for a live connection. */
export type SandboxOrder = {
  externalOrderId: string;
  currency: string;
  shipRegion: string | null;
  sellerState: string | null;
  lines: {
    externalLineId: string | null;
    externalSku: string | null;
    name: string;
    hsnSac: string | null;
    uom: string;
    quantity: string;
    unitPrice: string;
    taxRate: string;
    lineTotal: string;
  }[];
};

export type ChannelDocument = {
  externalId: string;
  externalOrderId: string;
  documentType: "invoice" | "credit_note";
  /** Marketplace document number (printed on the PDF). */
  number: string;
  issuedAt: string;
  /** Null amounts / currency: the ERP copies them from the linked order or invoice. */
  currency: string | null;
  subtotal: string | null;
  taxTotal: string | null;
  grandTotal: string | null;
  /** Credit notes: the marketplace invoice they reverse. */
  invoiceExternalId?: string | null;
  reason?: string | null;
  /** Line-level tax, when the channel provides it. Both or neither. */
  tax?: ChannelDocumentTax;
  lines?: ChannelDocumentLine[];
  /** PDF bytes (stored by the worker in the private marketplace-invoices bucket). */
  pdf: Uint8Array | null;
};

/** Marketplace-managed shipping: the channel's own AWB and printable label for one order. */
export type ChannelLabel = { awb: string; carrier: string; pdf: Uint8Array };

export type WebhookEnvelope = { headers: Record<string, string>; rawBody: string };

export type WebhookEvent = { eventType: string; externalOrderId: string | null; dedupeKey: string };

export interface MarketplaceAdapter {
  readonly connectorId: ConnectorId;
  readonly region: MarketplaceRegion;
  readonly mode: AdapterMode;
  testConnection(): Promise<AdapterResult<{ accountRef: string | null }>>;
  createListing(input: ListingInput): Promise<AdapterResult<ListingStatusResult>>;
  updateListing(input: ListingInput): Promise<AdapterResult<ListingStatusResult>>;
  deactivateListing(input: ListingRef): Promise<AdapterResult<ListingStatusResult>>;
  getListingStatus(input: ListingRef): Promise<AdapterResult<ListingStatusResult>>;
  pushInventory(input: InventoryPush): Promise<AdapterResult<{ acknowledgedQuantity: number }>>;
  /** Order hub (Phase 5A): one page of new / changed orders since the stored cursor. */
  fetchOrders(input: {
    since: string;
    cursor?: string | null;
    /** Sandbox simulator only: mapped SKUs + list prices to build realistic mock orders. */
    sandboxSkus?: { externalSku: string; price: string }[];
  }): Promise<
    AdapterResult<{ orders: ChannelOrder[]; nextCursor: string | null }>
  >;
  updateFulfillment(input: FulfillmentUpdate): Promise<AdapterResult<{ accepted: boolean }>>;
  fetchShippingLabel(input: { externalOrderId: string; format: "thermal_4x6" | "a4" }): Promise<AdapterResult<ChannelLabel>>;
  fetchInvoices(input: { externalOrderIds: string[]; sandboxOrder?: SandboxOrder | null }): Promise<AdapterResult<ChannelDocument[]>>;
  fetchCreditNotes(input: { externalOrderIds: string[]; sandboxOrder?: SandboxOrder | null }): Promise<AdapterResult<ChannelDocument[]>>;
  handleWebhook(input: WebhookEnvelope): Promise<AdapterResult<WebhookEvent[]>>;
}

export function adapterFailure(
  code: AdapterErrorCode,
  message: string,
  retryable: boolean,
  extra: { httpStatus?: number; issues?: ValidationIssue[] } = {}
): { ok: false; error: AdapterError } {
  return { ok: false, error: { code, message, retryable, ...extra } };
}
