import type { OrderLabelView } from "@/lib/logistics/label-dto";
import type { EwayNeed } from "@/lib/tax/eway-bill";

/**
 * Client-safe DTOs for Phase 5A. Money is a NUMERIC string (never a JS float). Money fields are
 * `null` when the viewer lacks `orders.view_money` (warehouse_staff pick / pack views).
 * No DTO here carries cost_price, margin or internal-only notes for public / buyer documents.
 */

export type AddressDto = {
  line1: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  countryCode: string | null;
};

type AddressInput = Partial<AddressDto> | undefined | null;

/** Form address -> RPC jsonb (snake_case, empty keys dropped). */
export function toRpcAddress(a: AddressInput): Record<string, string> {
  const out: Record<string, string> = {};
  if (!a) return out;
  const map: [keyof AddressDto, string][] = [
    ["line1", "line1"],
    ["line2", "line2"],
    ["city", "city"],
    ["region", "region"],
    ["postalCode", "postal_code"],
    ["countryCode", "country_code"],
  ];
  for (const [from, to] of map) {
    const value = a[from];
    if (typeof value === "string" && value.trim()) out[to] = value.trim();
  }
  return out;
}

/** RPC / DB jsonb -> DTO (unknown keys ignored, non-strings dropped). */
export function fromDbAddress(value: unknown): AddressDto {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof v[k] === "string" && (v[k] as string).trim() ? (v[k] as string) : null);
  return {
    line1: s("line1"),
    line2: s("line2"),
    city: s("city"),
    region: s("region"),
    postalCode: s("postal_code"),
    countryCode: s("country_code"),
  };
}

export function formatAddress(a: AddressDto): string {
  return [a.line1, a.line2, a.city, a.region, a.postalCode, a.countryCode].filter(Boolean).join(", ");
}

/** Why a line's tax is not simply its product's code (document_tax_notes, newest). Staff only, never in buyer documents. */
export type LineTaxNoteDto = { kind: "fallback" | "override"; reason: string | null; checkedAt: string | null };

export type TaxComponentDto = { code: string; rate: string; amount: string };

export type OrderListItem = {
  id: string;
  orderNumber: string | null;
  externalOrderId: string | null;
  channel: string;
  /** The manual store it was sold on, and that website's order number. */
  store: { id: string; name: string; orderRef: string } | null;
  source: string;
  status: string;
  paymentStatus: string;
  paymentType: string;
  customerName: string | null;
  currency: string;
  grandTotal: string | null;
  placedAt: string;
  slaDueAt: string | null;
  stockShort: boolean;
  /** Newest non-deleted invoice for this order, when the caller can see invoices. */
  latestInvoiceId: string | null;
  /** A line was taxed at the default rate or by hand and nobody has checked it yet. */
  taxToCheck: boolean;
  /** Where it ships from. */
  warehouseId: string | null;
  updatedAt: string;
};

/** A service taxed like the goods still has the rate from before the goods' tax changed. */
export type TransportRateHint = { lineNo: number; savedRate: string; goodsRate: string; goodsTaxCode: string | null };

export type OrderItemDto = {
  id: string;
  lineNo: number;
  productId: string | null;
  /** Null for a line that is not in the catalog. */
  itemKind: string | null;
  isTransportService: boolean;
  serviceTaxMode: string | null;
  sku: string | null;
  name: string;
  hsnSac: string | null;
  uom: string;
  quantity: string;
  reservedQty: string;
  fulfilledQty: string;
  returnedQty: string;
  unitPrice: string | null;
  discount: string | null;
  taxableValue: string | null;
  taxRate: string | null;
  taxAmount: string | null;
  lineTotal: string | null;
  taxComponents: TaxComponentDto[] | null;
  taxCode: string | null;
  taxNote: LineTaxNoteDto | null;
  /** Combo / bundle lines: recipe snapshot taken when the line was created (empty for simple SKUs). No money. */
  components: OrderItemComponentDto[];
};

export type OrderItemComponentDto = {
  id: string;
  productId: string;
  sku: string;
  name: string;
  uom: string;
  qtyPerBundle: string;
  totalQty: string;
  returnedQty: string;
};

export type OrderDetail = OrderListItem & {
  /** Hand-listed stores that now show more than is left of these SKUs. Filled by getOrder for confirmed orders. */
  oversoldStores: { store: string; sku: string; websiteQty: number; available: string }[];
  warehouseId: string | null;
  b2bAccountId: string | null;
  channelConnectionId: string | null;
  /** Persisted override; null = channel default (see orderShippingMode). */
  shippingMode: "self_ship" | "marketplace_managed" | null;
  customerPhone: string | null;
  customerEmail: string | null;
  customerTaxId: string | null;
  billingAddress: AddressDto;
  shippingAddress: AddressDto;
  placeOfSupply: string | null;
  taxProfileId: string | null;
  /** editable = a line's tax may still change; invoiced = only a credit note can correct it. */
  taxState: "editable" | "invoiced" | "shipped" | "fixed";
  /** The notes "Mark as checked" covers: the ones this page shows. Only lines charged the default rate need a check. */
  uncheckedTaxNoteIds: string[];
  transportRateHint: TransportRateHint | null;
  taxRegime: string | null;
  pricesIncludeTax: boolean;
  subtotal: string | null;
  taxTotal: string | null;
  discountTotal: string | null;
  roundingAdjustment: string | null;
  baseCurrency: string | null;
  exchangeRate: string | null;
  baseGrandTotal: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  externalStatus: string | null;
  cancelReason: string | null;
  notes: string | null;
  confirmedAt: string | null;
  packedAt: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  returnedAt: string | null;
  items: OrderItemDto[];
  invoices: InvoiceListItem[];
  canViewMoney: boolean;
  /** Null when the role cannot read labels (sales_rep / viewer). */
  label: OrderLabelView | null;
};

export type InvoiceListItem = {
  id: string;
  invoiceNumber: string;
  invoiceType: string;
  status: string;
  source: string;
  channel: string | null;
  orderId: string | null;
  buyerName: string | null;
  currency: string;
  grandTotal: string;
  amountPaid: string;
  amountCredited: string;
  /** Paid back in cash against credit notes. */
  amountRefunded: string;
  balanceDue: string;
  dueDate: string | null;
  issuedAt: string | null;
  hasPdf: boolean;
  updatedAt: string;
};

export type InvoiceItemDto = {
  id: string;
  lineNo: number;
  productId: string | null;
  sku: string | null;
  description: string;
  hsnSac: string | null;
  uom: string | null;
  quantity: string;
  creditedQty: string;
  unitPrice: string;
  discount: string;
  taxableValue: string;
  taxRate: string;
  taxAmount: string;
  lineTotal: string;
  taxComponents: TaxComponentDto[];
  taxCode: string | null;
};

/** A register with an open session, offered as the source of a cash refund. */
export type CashRefundRegisterDto = { id: string; code: string; name: string; currency: string };

export type PaymentDto = {
  id: string;
  receiptNumber: string | null;
  method: string;
  amount: string;
  currency: string;
  reference: string | null;
  tenderedAmount: string | null;
  changeAmount: string | null;
  status: string;
  receivedAt: string;
};

export type CreditNoteDto = {
  id: string;
  creditNumber: string;
  invoiceId: string;
  status: string;
  source: string;
  currency: string;
  subtotal: string;
  taxTotal: string;
  amount: string;
  reason: string | null;
  restocked: boolean;
  issuedAt: string | null;
  hasPdf: boolean;
};

export type PartyDto = {
  name: string | null;
  legalName?: string | null;
  taxId: string | null;
  email?: string | null;
  phone?: string | null;
  countryCode?: string | null;
  /** Seller only: EU / UK EORI, GST home state, invoice footer. */
  eori?: string | null;
  homeRegion?: string | null;
  footer?: string | null;
  supportEmail?: string | null;
  supportPhone?: string | null;
  address: AddressDto;
};

/** Seller contact line printed on invoices, credit notes and quotations. */
export function formatSupportContact(s: { supportEmail?: string | null; supportPhone?: string | null }): string {
  return [s.supportEmail, s.supportPhone].filter(Boolean).join(" | ");
}

/** Registered address from the business profile (`tenants.registered_address`, camelCase keys); empty when only the country is set. */
export function fromRegisteredAddress(value: unknown): AddressDto {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const a = fromDbAddress({ ...v, postal_code: v.postalCode ?? v.postal_code, country_code: v.countryCode ?? v.country_code });
  return a.line1 || a.line2 || a.city || a.region || a.postalCode ? a : fromDbAddress(null);
}

export type InvoiceDetail = InvoiceListItem & {
  b2bAccountId: string | null;
  /** POS bills: the register they were rung up on. */
  posRegisterId: string | null;
  /** Paid above what is still charged after credit notes, and not yet given back. */
  owedToBuyer: string;
  buyer: PartyDto;
  seller: PartyDto;
  placeOfSupply: string | null;
  supplyType: string | null;
  reverseCharge: boolean;
  taxRegime: string | null;
  pricesIncludeTax: boolean;
  subtotal: string;
  taxTotal: string;
  discountTotal: string;
  roundingAdjustment: string;
  baseCurrency: string | null;
  exchangeRate: string | null;
  baseGrandTotal: string | null;
  taxBreakdown: { code: string; rate: string; taxable_value: string; amount: string }[];
  irn: string | null;
  ewayBillNo: string | null;
  eway: EwayBillDetailsDto;
  /** Marketplace documents: whether the channel's tax lines were usable (GSTR-1 needs `verified`). */
  taxLinesStatus: "none" | "verified" | "rejected" | null;
  taxLinesError: string | null;
  creditTerms: string | null;
  notes: string | null;
  voidReason: string | null;
  voidedAt: string | null;
  items: InvoiceItemDto[];
  payments: PaymentDto[];
  creditNotes: CreditNoteDto[];
};

export type B2bAccountDto = {
  id: string;
  name: string;
  legalName: string | null;
  taxId: string | null;
  taxIdType: string | null;
  email: string | null;
  phone: string | null;
  billingAddress: AddressDto;
  shippingAddress: AddressDto;
  countryCode: string | null;
  placeOfSupply: string | null;
  currency: string | null;
  creditLimit: string | null;
  creditTerms: string;
  creditTermsDays: number;
  creditHold: boolean;
  wholesaleTier: string | null;
  taxExempt: boolean;
  notes: string | null;
  /** Unpaid balance in tenant base currency (app.b2b_outstanding). */
  outstanding: string;
  /** creditLimit set and outstanding >= 80% of it. */
  creditWarning: boolean;
  priceListId: string | null;
  assignedUserId: string | null;
  updatedAt: string;
};

export type PosRegisterDto = {
  id: string;
  warehouseId: string;
  code: string;
  name: string;
  isActive: boolean;
  openSession: PosSessionDto | null;
  updatedAt: string;
};

export type PosSessionDto = {
  id: string;
  registerId: string;
  status: string;
  currency: string;
  openingFloat: string;
  expectedCash: string | null;
  countedCash: string | null;
  openedAt: string;
  closedAt: string | null;
};

export type DocumentSeriesDto = {
  seriesKey: string;
  prefix: string;
  padding: number;
  nextNumber: string;
  /** Last Indian financial year confirmed for this series ("FY 2026-27"). */
  fiscalYear: string | null;
  /** Confirmed ahead of 1 April: replaces `prefix` from `pendingFrom`. */
  pendingPrefix: string | null;
  pendingFrom: string | null;
};

/** E-way bill transport details of one invoice or challan. Never carries an amount: warehouse staff read it. */
export type EwayBillDetailsDto = {
  transportMode: "road" | "rail" | "air" | "ship" | null;
  distanceKm: number | null;
  vehicleNumber: string | null;
  vehicleType: "regular" | "over_dimensional" | null;
  transporterId: string | null;
  transporterName: string | null;
  transporterDocNo: string | null;
  transporterDocDate: string | null;
  ewayBillNo: string | null;
  ewayBillGeneratedAt: string | null;
};

export type OrderEwayBillDto = {
  invoiceId: string;
  invoiceNumber: string;
  invoiceType: "tax_invoice" | "delivery_challan";
  need: EwayNeed;
  details: EwayBillDetailsDto;
};

export type ExchangeRateDto = {
  id: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: string;
  source: string | null;
  createdAt: string;
};

export type CreditNoteListItem = CreditNoteDto & {
  invoiceNumber: string;
  buyerName: string | null;
};

/** Sales on one manual store in the workspace currency, without cancelled and returned orders. */
export type StoreSalesDto = { storeId: string; name: string; archived: boolean; orders: number; total: string; currency: string | null };
