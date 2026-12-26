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

import { PdfDocument } from "../../lib/documents/pdf.ts";
import { renderShippingLabel } from "../../lib/logistics/label.ts";
import { extractTaxable, formatUnits, lineGross, parseUnits, sumUnits } from "../../lib/money/decimal.ts";

import { checkListingCompliance } from "./compliance.ts";
import { FLIPKART_STOCK_UNKNOWN } from "./live/flipkart.ts";
import { CONNECTORS } from "./registry.ts";
import {
  adapterFailure,
  type AdapterResult,
  type ChannelDocument,
  type ChannelDocumentLine,
  type ChannelLabel,
  type ChannelOrder,
  type ChannelOrderStatus,
  type ConnectorId,
  type FulfillmentUpdate,
  type InventoryPush,
  type ListingInput,
  type ListingRef,
  type ListingStatusResult,
  type MarketplaceAdapter,
  type MarketplaceRegion,
  type SandboxOrder,
} from "./types.ts";

/** Sandbox order / document currency per region (matches what the real channel would report). */
const REGION_CURRENCY: Record<MarketplaceRegion, string> = { IN: "INR", US: "USD", UK: "GBP", EU: "EUR", AE: "AED", GLOBAL: "USD" };
const REGION_ADDRESS: Record<MarketplaceRegion, ChannelOrder["shippingAddress"]> = {
  IN: { city: "Pune", region: "27", postalCode: "411001", countryCode: "IN" },
  US: { city: "Austin", region: "TX", postalCode: "73301", countryCode: "US" },
  UK: { city: "Leeds", region: "ENG", postalCode: "LS1 1UR", countryCode: "GB" },
  EU: { city: "Berlin", region: "BE", postalCode: "10115", countryCode: "DE" },
  AE: { city: "Dubai", region: "DU", postalCode: "00000", countryCode: "AE" },
  GLOBAL: { city: "Singapore", region: "SG", postalCode: "018956", countryCode: "SG" },
};
/** Simulated inclusive sales tax on sandbox orders (percent). */
const SANDBOX_TAX_RATE = "18";

/**
 * GST cases the Indian sandbox feed cycles through, one per feed page: within the seller's usual state (27) and across
 * states, consumers and registered buyers, and the kinds of 0% supply. Other regions keep one address and the 18% tax.
 */
type GstScenario = { state: string; gstin: string | null; rate: string; category: ChannelDocumentLine["taxCategory"] };
const GST_SCENARIOS: readonly GstScenario[] = [
  { state: "27", gstin: null, rate: SANDBOX_TAX_RATE, category: "taxable" },
  { state: "29", gstin: null, rate: SANDBOX_TAX_RATE, category: "taxable" },
  { state: "27", gstin: "27AAPFU0939F1ZV", rate: SANDBOX_TAX_RATE, category: "taxable" },
  { state: "29", gstin: "29AAGCB7383J1Z4", rate: "5", category: "taxable" },
  { state: "27", gstin: null, rate: "0", category: "nil_rated" },
  { state: "29", gstin: null, rate: "0", category: "exempt" },
  { state: "27", gstin: "27AAPFU0939F1ZV", rate: "0", category: "exempt" },
  { state: "29", gstin: "29AAGCB7383J1Z4", rate: "0", category: "non_gst" },
];
const GST_ADDRESS: Record<string, ChannelOrder["shippingAddress"]> = {
  "27": REGION_ADDRESS.IN,
  "29": { city: "Bengaluru", region: "29", postalCode: "560001", countryCode: "IN" },
};
const ORDERS_PER_PAGE = 2;
const MAX_SANDBOX_PAGES = 50;

function sandboxPdf(title: string, lines: string[]): Uint8Array {
  const doc = new PdfDocument(title);
  const page = doc.addPage(595.28, 841.89);
  page.text(40, 60, "SANDBOX DOCUMENT - NOT A REAL TAX INVOICE", { size: 9, font: "bold", gray: 0.5 });
  page.text(40, 90, title, { size: 16, font: "bold" });
  lines.forEach((l, i) => page.text(40, 120 + i * 14, l, { size: 10 }));
  return doc.toBytes();
}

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
    // Flipkart needs a stock count on create; like the live builder, an unknown one is refused, not sent as 0.
    if (this.connectorId === "flipkart" && typeof input.quantity !== "number") {
      const issue = { code: "stock_quantity_unknown", field: "maxListingQty", message: FLIPKART_STOCK_UNKNOWN };
      return adapterFailure("validation_failed", issue.message, false, { httpStatus: 400, issues: [issue] });
    }
    return this.accepted(input);
  }

  private accepted(input: ListingRef): AdapterResult<ListingStatusResult> {
    return {
      ok: true,
      data: { externalListingId: input.externalListingId ?? this.listingId(input.externalSku), status: "live", issues: [] },
      httpStatus: 200,
    };
  }

  /** An edit carries no stock: only pushInventory changes the simulated quantity. */
  async updateListing(input: ListingInput): Promise<AdapterResult<ListingStatusResult>> {
    return this.validate(input) ?? this.accepted(input);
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

  private digest(value: string, length = 10): string {
    return createHash("sha256").update(`${this.connectionId}:${value}`).digest("hex").slice(0, length).toUpperCase();
  }

  private orderId(page: number, index: number): string {
    return `SBX-${PREFIX[this.connectorId]}-${this.digest(`order:${page}:${index}`)}`;
  }

  /** The second order of a page takes the next page's case, so one page always mixes two. */
  private scenario(page: number, index: number): GstScenario {
    return this.region === "IN" ? GST_SCENARIOS[(page + index) % GST_SCENARIOS.length] : { ...GST_SCENARIOS[0] };
  }

  private scenarioOf(externalOrderId: string): GstScenario | null {
    for (let page = 0; page < MAX_SANDBOX_PAGES; page += 1) {
      for (let i = 0; i < ORDERS_PER_PAGE; i += 1) if (this.orderId(page, i) === externalOrderId) return this.scenario(page, i);
    }
    return null;
  }

  private mockOrder(page: number, index: number, skus: { externalSku: string; price: string }[], status: ChannelOrderStatus): ChannelOrder {
    const hint = skus.length ? skus[(page * ORDERS_PER_PAGE + index) % skus.length] : { externalSku: "SBX-UNMAPPED-SKU", price: "499" };
    const quantity = String(1 + ((page + index) % 2));
    const unitPrice = formatUnits(parseUnits(hint.price), 2);
    const lineTotal = lineGross(parseUnits(quantity), parseUnits(unitPrice), 2);
    const scenario = this.scenario(page, index);
    const taxable = extractTaxable(lineTotal, parseUnits(scenario.rate), 2);
    const placed = new Date();
    return {
      externalOrderId: this.orderId(page, index),
      status,
      externalStatus: status.toUpperCase(),
      placedAt: placed.toISOString(),
      slaDueAt: new Date(placed.getTime() + 2 * 86_400_000).toISOString(),
      currency: REGION_CURRENCY[this.region],
      paymentType: index % 2 === 0 ? "prepaid" : "cod",
      customerName: `Sandbox Buyer ${page}-${index}`,
      shippingAddress: this.region === "IN" ? GST_ADDRESS[scenario.state] : REGION_ADDRESS[this.region],
      lines: [
        {
          externalLineId: `${this.orderId(page, index)}-1`,
          externalSku: hint.externalSku,
          name: null,
          quantity,
          unitPrice,
          taxRate: scenario.rate,
          taxAmount: formatUnits(lineTotal - taxable, 2),
          lineTotal: formatUnits(lineTotal, 2),
        },
      ],
      totals: { grandTotal: formatUnits(lineTotal, 2) },
    };
  }

  /**
   * Deterministic order feed: cursor `sbx:<page>`. Each page returns two new orders and moves
   * the first order of the previous page forward (pending -> shipped), so status sync, stock
   * fulfilment and invoice fetches are all exercised. A mapped SKU containing SBX-DOWN
   * simulates a marketplace outage.
   */
  async fetchOrders(input: {
    since: string;
    cursor?: string | null;
    sandboxSkus?: { externalSku: string; price: string }[];
  }): Promise<AdapterResult<{ orders: ChannelOrder[]; nextCursor: string | null }>> {
    const skus = input.sandboxSkus ?? [];
    const outage = skus.map((s) => this.simulatedOutage(s.externalSku)).find((o) => o !== null);
    if (outage) return outage;
    const match = /^sbx:(\d{1,4})$/.exec(input.cursor ?? "");
    const page = match ? Number(match[1]) : 0;
    if (page >= MAX_SANDBOX_PAGES) return { ok: true, data: { orders: [], nextCursor: input.cursor ?? null }, httpStatus: 200 };
    const orders: ChannelOrder[] = [];
    for (let i = 0; i < ORDERS_PER_PAGE; i += 1) orders.push(this.mockOrder(page, i, skus, i === 0 ? "pending" : "confirmed"));
    if (page > 0) orders.push(this.mockOrder(page - 1, 0, skus, "shipped"));
    return { ok: true, data: { orders, nextCursor: `sbx:${page + 1}` }, httpStatus: 200 };
  }

  async updateFulfillment(input: FulfillmentUpdate): Promise<AdapterResult<{ accepted: boolean }>> {
    const outage = this.simulatedOutage(input.trackingNumber);
    if (outage) return outage;
    if (!input.externalOrderId || !input.trackingNumber) {
      return adapterFailure("validation_failed", "Tracking number is required", false, { httpStatus: 400 });
    }
    return { ok: true, data: { accepted: true }, httpStatus: 200 };
  }

  /** Marketplace-managed label: the channel's AWB, its own hub as the destination (no buyer PII). */
  async fetchShippingLabel(input: { externalOrderId: string; format: "thermal_4x6" | "a4" }): Promise<AdapterResult<ChannelLabel>> {
    const outage = this.simulatedOutage(input.externalOrderId);
    if (outage) return outage;
    const awb = `SBX${PREFIX[this.connectorId]}${this.digest(`label:${input.externalOrderId}`, 12)}`;
    const carrier = CONNECTORS[this.connectorId].family === "flipkart" ? "Ekart Logistics" : "Marketplace carrier";
    const blank = { phone: null, line1: null, line2: null, city: null, region: null, postalCode: null, countryCode: null };
    const pdf = renderShippingLabel(
      {
        id: input.externalOrderId, awb, carrier, serviceCode: null, serviceName: "Marketplace managed", orderNumber: input.externalOrderId,
        labelFormat: input.format, paymentMode: "prepaid", codAmount: "0", currency: null, billableWeightKg: null, ewayBillNumber: null,
        from: { name: "Seller", ...blank }, to: { name: "Marketplace sort centre", ...blank }, boxes: [],
      },
      { sandbox: true }
    );
    return { ok: true, data: { awb, carrier, pdf }, httpStatus: 200 };
  }

  /**
   * The GST lines an Indian marketplace would print for this mock order; {} for other regions or an unknown order. The
   * buyer pays what the order says; CGST and SGST are always equal, so an odd paisa of tax stays in the taxable value.
   */
  private gstDocument(orderId: string, order: SandboxOrder | null | undefined): Partial<ChannelDocument> {
    if (this.region !== "IN" || !order || order.externalOrderId !== orderId || order.currency !== "INR" || order.lines.length === 0) return {};
    const scenario = this.scenarioOf(orderId);
    const sellerState = order.sellerState ?? "27";
    const placeOfSupply = order.shipRegion ?? scenario?.state ?? sellerState;
    const intra = placeOfSupply === sellerState;
    const lines = order.lines.map((l): ChannelDocumentLine => {
      const total = parseUnits(l.lineTotal);
      const rate = parseUnits(l.taxRate);
      let tax = total - extractTaxable(total, rate, 2);
      if (intra && (tax / BigInt(100)) % BigInt(2) !== BigInt(0)) tax -= BigInt(100);
      const half = formatUnits(tax / BigInt(2), 2);
      return {
        externalLineId: l.externalLineId,
        externalSku: l.externalSku,
        description: l.name,
        hsnSac: l.hsnSac ?? "6109",
        uom: l.uom,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discount: "0",
        taxableValue: formatUnits(total - tax, 2),
        taxRate: formatUnits(rate),
        taxCategory: rate > BigInt(0) ? "taxable" : scenario && scenario.category !== "taxable" ? scenario.category : "nil_rated",
        cgstAmount: intra ? half : "0",
        sgstAmount: intra ? half : "0",
        igstAmount: intra ? "0" : formatUnits(tax, 2),
        lineTotal: formatUnits(total, 2),
      };
    });
    const sum = (key: "taxableValue" | "lineTotal") => sumUnits(lines.map((l) => parseUnits(l[key])));
    return {
      currency: order.currency,
      subtotal: formatUnits(sum("taxableValue"), 2),
      taxTotal: formatUnits(sum("lineTotal") - sum("taxableValue"), 2),
      grandTotal: formatUnits(sum("lineTotal"), 2),
      tax: {
        regime: "IN_GST",
        supplyType: intra ? "intra_state" : "inter_state",
        placeOfSupply,
        sellerGstin: null,
        sellerState,
        buyerGstin: scenario?.gstin ?? null,
        buyerName: scenario?.gstin ? "Sandbox Business Buyer" : null,
      },
      lines,
    };
  }

  /** One invoice per order. Indian orders carry GST lines; elsewhere amounts / currency are left to the ERP (copied from the order). */
  async fetchInvoices(input: { externalOrderIds: string[]; sandboxOrder?: SandboxOrder | null }): Promise<AdapterResult<ChannelDocument[]>> {
    const docs = input.externalOrderIds.map((orderId): ChannelDocument => {
      const number = `SBXINV-${this.digest(`inv:${orderId}`, 8)}`;
      return {
        externalId: `SBX-INV-${orderId}`,
        externalOrderId: orderId,
        documentType: "invoice",
        number,
        issuedAt: new Date().toISOString(),
        currency: null,
        subtotal: null,
        taxTotal: null,
        grandTotal: null,
        ...this.gstDocument(orderId, input.sandboxOrder),
        pdf: sandboxPdf(`Tax Invoice ${number}`, [`Marketplace order: ${orderId}`, `Channel: ${this.connectorId}`]),
      };
    });
    return { ok: true, data: docs, httpStatus: 200 };
  }

  /** Full credit note against the sandbox invoice of each order (RTO / return). */
  async fetchCreditNotes(input: { externalOrderIds: string[]; sandboxOrder?: SandboxOrder | null }): Promise<AdapterResult<ChannelDocument[]>> {
    const docs = input.externalOrderIds.map((orderId): ChannelDocument => {
      const number = `SBXCN-${this.digest(`cn:${orderId}`, 8)}`;
      return {
        externalId: `SBX-CN-${orderId}`,
        externalOrderId: orderId,
        documentType: "credit_note",
        number,
        issuedAt: new Date().toISOString(),
        currency: null,
        subtotal: null,
        taxTotal: null,
        grandTotal: null,
        ...this.gstDocument(orderId, input.sandboxOrder),
        invoiceExternalId: `SBX-INV-${orderId}`,
        reason: "Sandbox return to origin",
        pdf: sandboxPdf(`Credit Note ${number}`, [`Marketplace order: ${orderId}`, `Against invoice: SBX-INV-${orderId}`]),
      };
    });
    return { ok: true, data: docs, httpStatus: 200 };
  }

  async handleWebhook(): Promise<AdapterResult<[]>> {
    return { ok: true, data: [], httpStatus: 200 };
  }
}
