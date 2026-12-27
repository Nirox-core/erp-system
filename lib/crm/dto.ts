/**
 * Client-safe Phase 5B DTOs and the pure mappers that decide what each audience sees:
 *   staff (tenant_admin / operations_manager) - cost, margin, floor
 *   restricted (sales_rep / viewer)           - marginStatus + requiresMarginApproval only
 *   buyer (public link, PDF)                  - explicit allowlist, no internal field of any kind
 * The restricted and buyer shapes have no cost / margin keys at all (not nulls). Node-testable.
 */
import { fromDbAddress, type AddressDto } from "../orders/dto.ts";

import type { MarginStatus } from "./margin-core.ts";

export type LeadDto = {
  id: string;
  title: string;
  companyName: string | null;
  status: string;
  source: string | null;
  notes: string | null;
  b2bAccountId: string | null;
  priceListId: string | null;
  assignedUserId: string | null;
  assigneeName: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ContactDto = {
  id: string;
  leadId: string | null;
  b2bAccountId: string | null;
  fullName: string;
  email: string | null;
  phone: string | null;
  jobTitle: string | null;
  isPrimary: boolean;
  updatedAt: string;
};

export type DealDto = {
  id: string;
  name: string;
  stage: string;
  amount: string | null;
  currency: string;
  leadId: string | null;
  leadTitle: string | null;
  leadSource: string | null;
  b2bAccountId: string | null;
  b2bAccountName: string | null;
  assignedUserId: string | null;
  assigneeName: string | null;
  expectedCloseDate: string | null;
  notes: string | null;
  lostReason: string | null;
  closedAt: string | null;
  /** The three newest. */
  quoteNumbers: string[];
  updatedAt: string;
};

export type ActivityDto = {
  id: string;
  activityType: string;
  subject: string | null;
  notes: string | null;
  dueAt: string | null;
  completedAt: string | null;
  leadId: string | null;
  dealId: string | null;
  b2bAccountId: string | null;
  quotationId: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PriceListDto = {
  id: string;
  name: string;
  description: string | null;
  currency: string;
  isDefault: boolean;
  isActive: boolean;
  itemCount: number;
  updatedAt: string;
};
export type PriceListItemDto = { id: string; productId: string; sku: string; name: string; minQty: string; unitPrice: string };
export type PriceListDetail = PriceListDto & { items: PriceListItemDto[] };

/** `minMarginPct` is null for everyone but tenant_admin / operations_manager. */
export type QuoteSettingsDto = {
  minMarginPct: string | null;
  validityDays: number;
  reserveOnAccept: boolean;
  defaultTerms: string | null;
  updatedAt: string | null;
};

export type TaxComponent = { code: string; rate: string; amount: string };
export type TaxBreakdownRow = { code: string; rate: string; taxableValue: string; amount: string };

export type QuoteListItem = {
  id: string;
  quoteNumber: string;
  revision: number;
  status: string;
  /** status = sent / revision_requested and past expires_at. */
  expired: boolean;
  buyerName: string | null;
  currency: string;
  grandTotal: string;
  marginStatus: MarginStatus;
  requiresMarginApproval: boolean;
  hasPublicLink: boolean;
  dealId: string | null;
  leadId: string | null;
  b2bAccountId: string | null;
  assignedUserId: string | null;
  assigneeName: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type QuoteBuyer = { name: string | null; phone: string | null; email: string | null; taxId: string | null };

export type QuoteLineDto = {
  id: string;
  lineNo: number;
  productId: string | null;
  sku: string | null;
  description: string;
  hsnSac: string | null;
  uom: string;
  quantity: string;
  mrp: string | null;
  listUnitPrice: string | null;
  priceSource: string;
  unitPrice: string;
  discount: string;
  taxableValue: string;
  taxRate: string;
  taxAmount: string;
  taxComponents: TaxComponent[];
  lineTotal: string;
  taxCode: string | null;
  /** Internal: never copied to the buyer page or PDF. */
  taxNote: { kind: "fallback" | "override"; reason: string | null } | null;
};
export type StaffQuoteLineDto = QuoteLineDto & { costPrice: string | null; marginPct: string | null };

export type QuoteHeader = QuoteListItem & {
  contactId: string | null;
  priceListId: string | null;
  warehouseId: string | null;
  buyer: QuoteBuyer;
  billingAddress: AddressDto;
  shippingAddress: AddressDto;
  buyerNotes: string | null;
  internalNotes: string | null;
  terms: string | null;
  taxProfileId: string | null;
  taxRegime: string | null;
  pricesIncludeTax: boolean;
  placeOfSupply: string | null;
  reverseCharge: boolean;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  roundingAdjustment: string;
  baseCurrency: string | null;
  exchangeRate: string | null;
  baseGrandTotal: string | null;
  showImages: boolean;
  showMrp: boolean;
  marginDecision: string;
  marginDecidedAt: string | null;
  marginDecisionNote: string | null;
  sentAt: string | null;
  acceptedAt: string | null;
  acceptedByName: string | null;
  acceptedVia: string | null;
  revisionRequestedAt: string | null;
  buyerMessage: string | null;
  reserveOnAccept: boolean;
  reservationState: string;
  convertedKind: string | null;
  convertedOrderId: string | null;
  convertedInvoiceId: string | null;
  convertedAt: string | null;
};
export type QuoteRevisionDto = {
  fromRevision: number;
  toRevision: number;
  changeSummary: string | null;
  createdAt: string;
  /** Buyer-safe copy of the superseded revision. */
  snapshot: Record<string, unknown>;
};

type QuoteDetailBase = QuoteHeader & { taxBreakdown: TaxBreakdownRow[]; revisions: QuoteRevisionDto[] };
export type StaffQuoteDetail = QuoteDetailBase & {
  view: "staff";
  costTotal: string | null;
  marginPct: string | null;
  minMarginPct: string | null;
  lines: StaffQuoteLineDto[];
};
export type RestrictedQuoteDetail = QuoteDetailBase & { view: "restricted"; lines: QuoteLineDto[] };
export type QuoteDetail = StaffQuoteDetail | RestrictedQuoteDetail;

/** Rows of app.quote_margins(): itemId null = the quote itself. Empty for non-managers. */
export type MarginRow = { itemId: string | null; costPrice: string | null; marginPct: string | null };

export function buildQuoteDetail(
  base: QuoteDetailBase,
  lines: readonly QuoteLineDto[],
  internal: { margins: readonly MarginRow[]; minMarginPct: string | null } | null
): QuoteDetail {
  if (!internal) return { ...base, view: "restricted", lines: lines.map(pickLine) };
  const byItem = new Map(internal.margins.map((m) => [m.itemId, m]));
  const total = byItem.get(null);
  return {
    ...base,
    view: "staff",
    costTotal: total?.costPrice ?? null,
    marginPct: total?.marginPct ?? null,
    minMarginPct: internal.minMarginPct,
    lines: lines.map((l) => ({
      ...pickLine(l),
      costPrice: byItem.get(l.id)?.costPrice ?? null,
      marginPct: byItem.get(l.id)?.marginPct ?? null,
    })),
  };
}

/** Copies known keys only, so an extra column added to a query can never ride along. */
function pickLine(l: QuoteLineDto): QuoteLineDto {
  return {
    id: l.id,
    lineNo: l.lineNo,
    productId: l.productId,
    sku: l.sku,
    description: l.description,
    hsnSac: l.hsnSac,
    uom: l.uom,
    quantity: l.quantity,
    mrp: l.mrp,
    listUnitPrice: l.listUnitPrice,
    priceSource: l.priceSource,
    unitPrice: l.unitPrice,
    discount: l.discount,
    taxableValue: l.taxableValue,
    taxRate: l.taxRate,
    taxAmount: l.taxAmount,
    taxComponents: l.taxComponents,
    lineTotal: l.lineTotal,
    taxCode: l.taxCode,
    taxNote: l.taxNote,
  };
}

// ---------------------------------------------------------------------------
// Buyer (public) view
// ---------------------------------------------------------------------------
export type PublicQuoteState = "open" | "revision_requested" | "accepted" | "expired";

export type BuyerQuoteLine = {
  lineNo: number;
  sku: string | null;
  description: string;
  hsnSac: string | null;
  uom: string;
  quantity: string;
  mrp: string | null;
  unitPrice: string;
  discount: string;
  taxableValue: string;
  taxRate: string;
  taxAmount: string;
  lineTotal: string;
  /** Short-lived signed URL (10 minutes), only when the seller enabled images. */
  imageUrl: string | null;
};

export type BuyerSeller = {
  name: string;
  legalName: string | null;
  countryCode: string | null;
  taxId: string | null;
  /** Registered business address (empty until the business profile has one). */
  address: AddressDto;
  supportEmail: string | null;
  supportPhone: string | null;
  footer: string | null;
  accentColor: string | null;
  logoUrl: string | null;
};

export type BuyerQuoteDto = {
  state: PublicQuoteState;
  quoteNumber: string;
  revision: number;
  sentAt: string | null;
  expiresAt: string | null;
  acceptedAt: string | null;
  acceptedByName: string | null;
  buyerMessage: string | null;
  seller: BuyerSeller;
  buyer: QuoteBuyer;
  billingAddress: AddressDto;
  shippingAddress: AddressDto;
  currency: string;
  taxRegime: string | null;
  pricesIncludeTax: boolean;
  placeOfSupply: string | null;
  reverseCharge: boolean;
  buyerNotes: string | null;
  terms: string | null;
  showImages: boolean;
  showMrp: boolean;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  roundingAdjustment: string;
  grandTotal: string;
  taxBreakdown: TaxBreakdownRow[];
  lines: BuyerQuoteLine[];
};

/** An expired, unanswered quote shows who sent it and that it lapsed; no prices. */
export type ExpiredQuoteDto = { state: "expired"; quoteNumber: string; expiresAt: string | null; seller: BuyerSeller };
export type PublicQuoteDto = BuyerQuoteDto | ExpiredQuoteDto;

/** Server-only half of the public payload: used to sign images, never returned to a client. */
export type PublicQuoteServerRef = {
  tenantId: string;
  logoPath: string | null;
  timeZone: string;
  images: { lineNo: number; path: string }[];
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const dec = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "0");
const int = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) ? v : 0);
const isoTime = (v: unknown): string | null => {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function toQuoteBuyer(value: unknown): QuoteBuyer {
  const b = obj(value);
  return { name: str(b.name), phone: str(b.phone), email: str(b.email), taxId: str(b.tax_id) };
}

export function toTaxBreakdown(value: unknown): TaxBreakdownRow[] {
  return arr(value).map((b) => ({
    code: str(b.code) ?? "",
    rate: dec(b.rate),
    taxableValue: dec(b.taxable_value),
    amount: dec(b.amount),
  }));
}

/** app.public_quote_get() payload -> what a buyer may see, plus the server-only signing reference. */
export function toPublicQuote(payload: unknown): { quote: PublicQuoteDto; server: PublicQuoteServerRef } {
  const p = obj(payload);
  const s = obj(p.seller);
  const ref = obj(p.server);
  const seller: BuyerSeller = {
    name: str(s.name) ?? "",
    legalName: str(s.legal_name),
    countryCode: str(s.country_code),
    taxId: str(s.tax_id),
    address: fromDbAddress(s.address),
    supportEmail: str(s.support_email),
    supportPhone: str(s.support_phone),
    footer: str(s.footer),
    accentColor: str(s.accent_color),
    logoUrl: null,
  };
  const server: PublicQuoteServerRef = {
    tenantId: str(ref.tenant_id) ?? "",
    logoPath: str(ref.logo_path),
    timeZone: str(ref.timezone) ?? "UTC",
    images: arr(ref.images).flatMap((i) => {
      const path = str(i.path);
      return path ? [{ lineNo: int(i.line_no), path }] : [];
    }),
  };
  const quoteNumber = str(p.quote_number) ?? "";
  if (p.state === "expired") {
    return { quote: { state: "expired", quoteNumber, expiresAt: isoTime(p.expires_at), seller }, server };
  }
  const state: PublicQuoteState = p.state === "accepted" || p.state === "revision_requested" ? p.state : "open";
  return {
    quote: {
      state,
      quoteNumber,
      revision: int(p.revision),
      sentAt: isoTime(p.sent_at),
      expiresAt: isoTime(p.expires_at),
      acceptedAt: isoTime(p.accepted_at),
      acceptedByName: str(p.accepted_by_name),
      buyerMessage: str(p.buyer_message),
      seller,
      buyer: toQuoteBuyer(p.buyer),
      billingAddress: fromDbAddress(p.billing_address),
      shippingAddress: fromDbAddress(p.shipping_address),
      currency: (str(p.currency) ?? "").trim(),
      taxRegime: str(p.tax_regime),
      pricesIncludeTax: p.prices_include_tax === true,
      placeOfSupply: str(p.place_of_supply),
      reverseCharge: p.reverse_charge === true,
      buyerNotes: str(p.buyer_notes),
      terms: str(p.terms),
      showImages: p.show_images === true,
      showMrp: p.show_mrp === true,
      subtotal: dec(p.subtotal),
      discountTotal: dec(p.discount_total),
      taxTotal: dec(p.tax_total),
      roundingAdjustment: dec(p.rounding_adjustment),
      grandTotal: dec(p.grand_total),
      taxBreakdown: toTaxBreakdown(p.tax_breakdown),
      lines: arr(p.lines).map((l) => ({
        lineNo: int(l.line_no),
        sku: str(l.sku),
        description: str(l.description) ?? "",
        hsnSac: str(l.hsn_sac),
        uom: str(l.uom) ?? "ea",
        quantity: dec(l.quantity),
        mrp: str(l.mrp),
        unitPrice: dec(l.unit_price),
        discount: dec(l.discount),
        taxableValue: dec(l.taxable_value),
        taxRate: dec(l.tax_rate),
        taxAmount: dec(l.tax_amount),
        lineTotal: dec(l.line_total),
        imageUrl: null,
      })),
    },
    server,
  };
}

/** Staff quote -> the exact buyer view, so the staff PDF and the buyer PDF are the same document. */
export function buyerViewOfQuote(q: QuoteDetail, seller: BuyerSeller): BuyerQuoteDto {
  return {
    state: q.status === "accepted" || q.status === "converted" ? "accepted" : q.status === "revision_requested" ? "revision_requested" : "open",
    quoteNumber: q.quoteNumber,
    revision: q.revision,
    sentAt: q.sentAt ?? q.updatedAt,
    expiresAt: q.expiresAt,
    acceptedAt: q.acceptedAt,
    acceptedByName: q.acceptedByName,
    buyerMessage: q.buyerMessage,
    seller,
    buyer: q.buyer,
    billingAddress: q.billingAddress,
    shippingAddress: q.shippingAddress,
    currency: q.currency,
    taxRegime: q.taxRegime,
    pricesIncludeTax: q.pricesIncludeTax,
    placeOfSupply: q.placeOfSupply,
    reverseCharge: q.reverseCharge,
    buyerNotes: q.buyerNotes,
    terms: q.terms,
    showImages: q.showImages,
    showMrp: q.showMrp,
    subtotal: q.subtotal,
    discountTotal: q.discountTotal,
    taxTotal: q.taxTotal,
    roundingAdjustment: q.roundingAdjustment,
    grandTotal: q.grandTotal,
    taxBreakdown: q.taxBreakdown,
    lines: q.lines.map((l) => ({
      lineNo: l.lineNo,
      sku: l.sku,
      description: l.description,
      hsnSac: l.hsnSac,
      uom: l.uom,
      quantity: l.quantity,
      mrp: q.showMrp ? l.mrp : null,
      unitPrice: l.unitPrice,
      discount: l.discount,
      taxableValue: l.taxableValue,
      taxRate: l.taxRate,
      taxAmount: l.taxAmount,
      lineTotal: l.lineTotal,
      imageUrl: null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Pricing preview and Customer 360
// ---------------------------------------------------------------------------
export type QuotePreviewLine = {
  lineNo: number;
  productId: string | null;
  quantity: string;
  mrp: string | null;
  listUnitPrice: string | null;
  priceSource: string;
  unitPrice: string;
  discount: string;
  taxableValue: string;
  taxCode: string | null;
  taxRate: string;
  /** The product's code has no rate, so the default rate is used. */
  taxFallback: boolean;
  taxAmount: string;
  lineTotal: string;
  /** Sellable stock at the chosen location; null without a location or for custom lines. */
  available: string | null;
};
export type QuotePreview = {
  currency: string;
  baseCurrency: string;
  exchangeRate: string;
  priceListId: string | null;
  /** The buyer's list is in another currency / inactive / not in the plan, so catalog prices apply. */
  priceListIgnored: "currency" | "inactive" | "feature_disabled" | null;
  lines: QuotePreviewLine[];
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  roundingAdjustment: string;
  grandTotal: string;
  baseGrandTotal: string;
  /**
   * Managers only, null otherwise. Reps learn ok / below_floor when they save: an unsaved what-if
   * would let anyone binary-search the floor (and so the cost) without leaving a trace.
   */
  margin: {
    status: MarginStatus;
    marginPct: string | null;
    costTotal: string | null;
    minMarginPct: string;
    lines: { costPrice: string | null; marginPct: string | null; belowFloor: boolean }[];
  } | null;
};

export type Customer360 = {
  lead: LeadDto | null;
  account: {
    id: string;
    name: string;
    legalName: string | null;
    taxId: string | null;
    email: string | null;
    phone: string | null;
    billingAddress: AddressDto;
    shippingAddress: AddressDto;
    placeOfSupply: string | null;
    currency: string | null;
    priceListId: string | null;
    priceListName: string | null;
    assignedUserId: string | null;
    assigneeName: string | null;
    updatedAt: string;
  } | null;
  /** Base currency. Null for sales reps and when the customer has no B2B account. */
  credit: {
    currency: string;
    creditLimit: string | null;
    creditTerms: string;
    creditHold: boolean;
    outstanding: string;
    overdue: string;
    overdueInvoices: number;
  } | null;
  contacts: ContactDto[];
  deals: DealDto[];
  quotations: QuoteListItem[];
  orders: { id: string; orderNumber: string | null; status: string; currency: string; grandTotal: string | null; placedAt: string }[];
  activities: ActivityDto[];
};
