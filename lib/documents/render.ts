/**
 * Business document models + renderers (A4 and 80 mm thermal). Pure and node-testable.
 *
 * Builders take the internal DTOs and copy ONLY buyer-facing fields into a DocumentModel: no
 * cost price, margin, internal notes or audit data ever reaches a rendered document. Money is
 * printed from NUMERIC strings with ISO currency codes (no hardcoded symbols).
 */
import { currencyMinorUnits, formatUnits, isCurrencyExact, parseUnits } from "../money/decimal.ts";
import { formatAddress, formatSupportContact, type CreditNoteDto, type InvoiceDetail, type OrderDetail, type PartyDto } from "../orders/dto.ts";
import { zatcaQrPayload } from "../tax/engine.ts";
import { upiQrForInvoice, type UpiPayee, type UpiQr } from "../invoices/upi-qr.ts";

import type { PdfImage } from "./pdf-image.ts";
import { PdfDocument, textWidth, wrapText, type PdfFont, type PdfPage, type TextAlign } from "./pdf.ts";

export type DocumentKind =
  | "tax_invoice"
  | "proforma"
  | "delivery_challan"
  | "credit_note"
  | "debit_note"
  | "pos_receipt"
  | "picklist"
  | "packing_slip"
  | "quotation";

export type DocumentColumn = { key: string; label: string; width: number; align?: TextAlign; wrap?: boolean };

export type DocumentModel = {
  kind: DocumentKind;
  title: string;
  number: string;
  date: string | null;
  status: string | null;
  seller: { name: string; lines: string[] };
  billTo: { heading: string; name: string; lines: string[] } | null;
  shipTo: { heading: string; name: string; lines: string[] } | null;
  meta: [string, string][];
  columns: DocumentColumn[];
  rows: Record<string, string>[];
  /** Thumbnail per row, drawn in the column with key "image" (A4 only). */
  images?: (PdfImage | null)[];
  totals: { label: string; value: string; strong?: boolean }[];
  taxSummary: { label: string; taxable: string; amount: string }[];
  notes: string[];
  footer: string | null;
  qrPayload: string | null;
  /** Payment code of an unpaid INR invoice. */
  upiQr?: Pick<UpiQr, "matrix" | "caption"> | null;
};

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------
function group(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "1234.5000" + "INR" -> "INR 1,234.50" (currency minor units, half-away rounding already applied in SQL). */
export function formatMoney(value: string | null | undefined, currency: string | null, withCode = true): string {
  if (value === null || value === undefined || value === "") return "";
  const decimals = currency ? currencyMinorUnits(currency) : 2;
  const text = formatUnits(parseUnits(value), decimals);
  const negative = text.startsWith("-");
  const [i, f] = (negative ? text.slice(1) : text).split(".");
  const body = `${negative ? "-" : ""}${group(i)}${f ? `.${f}` : ""}`;
  return withCode && currency ? `${currency} ${body}` : body;
}

/** A unit price keeps the decimals it was entered with (a cost can be below one paisa). */
function formatUnitPrice(value: string, currency: string): string {
  const units = parseUnits(value);
  return isCurrencyExact(units, currency) ? formatMoney(value, currency, false) : formatUnits(units);
}

export function formatQty(value: string): string {
  return formatUnits(parseUnits(value));
}

function formatRate(value: string): string {
  return `${formatUnits(parseUnits(value))}%`;
}

function formatDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

/** Calendar day (YYYY-MM-DD) of a timestamp in the given time zone; date-only values pass through. */
export function localDay(iso: string | null, timeZone = "UTC"): string | null {
  if (!iso || iso.length === 10) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

const nonEmpty = (xs: (string | null | undefined)[]): string[] => xs.filter((x): x is string => !!x && x.trim() !== "");

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------
const TITLES: Record<string, string> = {
  tax_invoice: "TAX INVOICE",
  invoice: "INVOICE",
  proforma: "PROFORMA INVOICE",
  delivery_challan: "DELIVERY CHALLAN",
  credit_note: "CREDIT NOTE",
  debit_note: "DEBIT NOTE",
  pos_receipt: "TAX INVOICE / RECEIPT",
  picklist: "PICK LIST",
  packing_slip: "PACKING SLIP",
};

function partyLines(seller: PartyDto): string[] {
  return nonEmpty([
    seller.legalName && seller.legalName !== seller.name ? seller.legalName : null,
    formatAddress(seller.address),
    seller.taxId ? `Tax ID: ${seller.taxId}` : null,
    seller.eori ? `EORI: ${seller.eori}` : null,
    formatSupportContact(seller),
  ]);
}
const sellerLines = (inv: InvoiceDetail): string[] => partyLines(inv.seller);

function buyerLines(inv: InvoiceDetail): string[] {
  return nonEmpty([
    formatAddress(inv.buyer.address),
    inv.buyer.taxId ? `Tax ID: ${inv.buyer.taxId}` : null,
    inv.buyer.email ?? null,
  ]);
}

/** ZATCA phase-1 QR text for Saudi VAT invoices (rendered as the TLV base64 payload). */
function zatcaFor(inv: InvoiceDetail): string | null {
  if (inv.seller.countryCode !== "SA" || !inv.seller.taxId) return null;
  if (inv.taxRegime !== "AE_VAT" && inv.taxRegime !== "GCC_VAT") return null;
  return zatcaQrPayload({
    sellerName: (inv.seller.legalName ?? inv.seller.name ?? "").slice(0, 200),
    vatNumber: inv.seller.taxId,
    timestamp: inv.issuedAt ?? new Date(0).toISOString(),
    total: formatMoney(inv.grandTotal, inv.currency, false).replace(/,/g, ""),
    vatTotal: formatMoney(inv.taxTotal, inv.currency, false).replace(/,/g, ""),
  });
}

function taxSummary(inv: InvoiceDetail): DocumentModel["taxSummary"] {
  return inv.taxBreakdown.map((b) => ({
    label: `${b.code} ${formatRate(b.rate)}`,
    taxable: formatMoney(b.taxable_value, inv.currency, false),
    amount: formatMoney(b.amount, inv.currency, false),
  }));
}

function invoiceMeta(inv: InvoiceDetail): [string, string][] {
  const meta: [string, string][] = [];
  if (inv.dueDate) meta.push(["Due date", formatDate(inv.dueDate)]);
  if (inv.placeOfSupply) meta.push(["Place of supply", inv.placeOfSupply]);
  if (inv.supplyType) meta.push(["Supply type", inv.supplyType.replace(/_/g, " ")]);
  if (inv.reverseCharge) meta.push(["Reverse charge", "Yes - tax payable by recipient"]);
  if (inv.creditTerms) meta.push(["Terms", inv.creditTerms.replace(/_/g, " ")]);
  if (inv.irn) meta.push(["IRN", inv.irn]);
  if (inv.ewayBillNo) meta.push(["E-way bill", inv.ewayBillNo]);
  if (inv.exchangeRate && inv.baseCurrency && inv.baseCurrency !== inv.currency) {
    const rate = /^\d+(\.\d+)?$/.test(inv.exchangeRate) ? inv.exchangeRate.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") : "";
    if (rate) meta.push(["Exchange rate", `1 ${inv.currency} = ${rate} ${inv.baseCurrency}`]);
  }
  return meta;
}

/** `payee` = the workspace's UPI details; the code appears only while an ERP tax invoice in INR has a balance due. */
export function invoiceDocument(inv: InvoiceDetail, timeZone = "UTC", payee: UpiPayee = { upiId: null, payeeName: null }): DocumentModel {
  const gst = inv.taxRegime === "IN_GST";
  const kind: DocumentKind =
    inv.invoiceType === "proforma"
      ? "proforma"
      : inv.invoiceType === "delivery_challan"
        ? "delivery_challan"
        : inv.channel === "offline_pos"
          ? "pos_receipt"
          : "tax_invoice";
  const title = kind === "tax_invoice" && !gst && inv.taxRegime === "NONE" ? TITLES.invoice : TITLES[kind];
  const columns: DocumentColumn[] = [
    { key: "n", label: "#", width: 0.04 },
    { key: "item", label: "Item", width: gst ? 0.27 : 0.35, wrap: true },
    ...(gst ? [{ key: "hsn", label: "HSN/SAC", width: 0.08 }] : []),
    { key: "qty", label: "Qty", width: 0.07, align: "right" as const },
    { key: "rate", label: "Rate", width: 0.1, align: "right" as const },
    { key: "disc", label: "Disc.", width: 0.08, align: "right" as const },
    { key: "taxable", label: "Taxable", width: 0.11, align: "right" as const },
    { key: "taxRate", label: "Tax %", width: 0.07, align: "right" as const },
    { key: "total", label: "Amount", width: 0.18, align: "right" as const },
  ];
  const m = (v: string) => formatMoney(v, inv.currency, false);
  const totals: DocumentModel["totals"] = [{ label: "Taxable value", value: m(inv.subtotal) }];
  if (parseUnits(inv.discountTotal) !== BigInt(0)) totals.push({ label: "Discount (incl. above)", value: m(inv.discountTotal) });
  const byCode = new Map<string, bigint>();
  for (const b of inv.taxBreakdown) byCode.set(b.code, (byCode.get(b.code) ?? BigInt(0)) + parseUnits(b.amount));
  for (const [code, amount] of byCode) totals.push({ label: code, value: m(formatUnits(amount)) });
  if (parseUnits(inv.roundingAdjustment) !== BigInt(0)) totals.push({ label: "Rounding", value: m(inv.roundingAdjustment) });
  totals.push({ label: `Total (${inv.currency})`, value: m(inv.grandTotal), strong: true });
  if (kind === "tax_invoice" || kind === "pos_receipt") {
    if (parseUnits(inv.amountPaid) !== BigInt(0)) totals.push({ label: "Paid", value: m(inv.amountPaid) });
    if (parseUnits(inv.amountCredited) !== BigInt(0)) totals.push({ label: "Credited", value: m(inv.amountCredited) });
    if (parseUnits(inv.amountRefunded) !== BigInt(0)) totals.push({ label: "Refunded", value: m(inv.amountRefunded) });
    totals.push({ label: "Balance due", value: m(inv.balanceDue), strong: true });
  }
  if (inv.baseGrandTotal && inv.baseCurrency && inv.baseCurrency !== inv.currency) {
    totals.push({ label: `Total (${inv.baseCurrency})`, value: formatMoney(inv.baseGrandTotal, inv.baseCurrency, false) });
  }
  const notes = nonEmpty([
    kind === "proforma" ? "This is a proforma invoice and not a demand for payment or a tax invoice." : null,
    kind === "delivery_challan" ? "Goods sent on delivery challan; a tax invoice follows separately." : null,
    inv.reverseCharge ? "Tax on this supply is payable on reverse charge by the recipient." : null,
    ...(inv.payments.length && kind === "pos_receipt"
      ? inv.payments.map(
          (p) =>
            `Paid ${p.method.replace(/_/g, " ")} ${formatMoney(p.amount, p.currency)}${
              p.changeAmount && parseUnits(p.changeAmount) > BigInt(0) ? ` (change ${formatMoney(p.changeAmount, p.currency)})` : ""
            }`
        )
      : []),
  ]);
  return {
    kind,
    title,
    number: inv.invoiceNumber,
    date: localDay(inv.issuedAt, timeZone),
    status: inv.status === "void" ? "VOID" : null,
    seller: { name: inv.seller.name ?? "", lines: sellerLines(inv) },
    billTo: inv.buyer.name || inv.buyer.taxId ? { heading: "Bill to", name: inv.buyer.name ?? "", lines: buyerLines(inv) } : null,
    shipTo: null,
    meta: invoiceMeta(inv),
    columns,
    rows: inv.items.map((i) => ({
      n: String(i.lineNo),
      item: i.sku ? `${i.description} (${i.sku})` : i.description,
      hsn: i.hsnSac ?? "",
      qty: `${formatQty(i.quantity)}${i.uom && i.uom !== "ea" ? ` ${i.uom}` : ""}`,
      rate: m(i.unitPrice),
      disc: parseUnits(i.discount) === BigInt(0) ? "" : m(i.discount),
      taxable: m(i.taxableValue),
      taxRate: formatRate(i.taxRate),
      total: m(i.lineTotal),
    })),
    totals,
    taxSummary: taxSummary(inv),
    notes,
    footer: inv.seller.footer ?? null,
    qrPayload: zatcaFor(inv),
    upiQr: upiQrForInvoice(inv, { upiId: payee.upiId, payeeName: payee.payeeName ?? inv.seller.legalName ?? inv.seller.name }),
  };
}

export type CreditNoteLine = {
  description: string;
  sku: string | null;
  hsnSac: string | null;
  quantity: string;
  taxableValue: string;
  taxAmount: string;
  lineTotal: string;
};

export function creditNoteDocument(
  inv: InvoiceDetail,
  cn: CreditNoteDto,
  lines: CreditNoteLine[],
  timeZone = "UTC"
): DocumentModel {
  const m = (v: string) => formatMoney(v, cn.currency, false);
  return {
    kind: "credit_note",
    title: TITLES.credit_note,
    number: cn.creditNumber,
    date: localDay(cn.issuedAt, timeZone),
    status: cn.status === "void" ? "VOID" : null,
    seller: { name: inv.seller.name ?? "", lines: sellerLines(inv) },
    billTo: inv.buyer.name || inv.buyer.taxId ? { heading: "Issued to", name: inv.buyer.name ?? "", lines: buyerLines(inv) } : null,
    shipTo: null,
    meta: nonEmpty([inv.invoiceNumber]).map((n) => ["Against invoice", n] as [string, string]).concat(
      cn.reason ? [["Reason", cn.reason]] : [],
      inv.placeOfSupply ? [["Place of supply", inv.placeOfSupply]] : []
    ),
    columns: [
      { key: "n", label: "#", width: 0.05 },
      { key: "item", label: "Item", width: inv.taxRegime === "IN_GST" ? 0.39 : 0.49, wrap: true },
      ...(inv.taxRegime === "IN_GST" ? [{ key: "hsn", label: "HSN/SAC", width: 0.1 }] : []),
      { key: "qty", label: "Qty", width: 0.08, align: "right" },
      { key: "taxable", label: "Taxable", width: 0.13, align: "right" },
      { key: "tax", label: "Tax", width: 0.11, align: "right" },
      { key: "total", label: "Amount", width: 0.14, align: "right" },
    ],
    rows: lines.map((l, i) => ({
      n: String(i + 1),
      item: l.sku ? `${l.description} (${l.sku})` : l.description,
      hsn: l.hsnSac ?? "",
      qty: formatQty(l.quantity),
      taxable: m(l.taxableValue),
      tax: m(l.taxAmount),
      total: m(l.lineTotal),
    })),
    totals: [
      { label: "Taxable value", value: m(cn.subtotal) },
      { label: "Tax", value: m(cn.taxTotal) },
      { label: `Credit total (${cn.currency})`, value: m(cn.amount), strong: true },
    ],
    taxSummary: [],
    notes: cn.restocked ? ["Returned goods restocked."] : [],
    footer: inv.seller.footer ?? null,
    qrPayload: null,
  };
}

export type DebitNoteDocumentInput = {
  number: string;
  issuedAt: string;
  poNumber: string | null;
  reason: string;
  currency: string;
  baseCurrency: string;
  exchangeRate: string;
  subtotal: string;
  taxTotal: string;
  grandTotal: string;
  baseGrandTotal: string;
  notes: string | null;
  seller: PartyDto;
  supplier: { name: string; taxId: string | null; contactName: string | null; email: string | null; phone: string | null; address: string | null };
  lines: {
    lineNo: number;
    sku: string;
    name: string;
    hsnSac: string | null;
    uom: string;
    batchNumber: string | null;
    expiryDate: string | null;
    quantity: string;
    unitCost: string;
    lineSubtotal: string;
    taxRate: string;
    taxAmount: string;
    lineTotal: string;
  }[];
};

/** Debit note to a supplier, from the snapshot stored when it was issued. */
export function debitNoteDocument(d: DebitNoteDocumentInput, timeZone = "UTC"): DocumentModel {
  const m = (v: string) => formatMoney(v, d.currency, false);
  const byRate = new Map<string, { taxable: bigint; tax: bigint }>();
  for (const l of d.lines) {
    const rate = formatRate(l.taxRate);
    const sum = byRate.get(rate) ?? { taxable: BigInt(0), tax: BigInt(0) };
    byRate.set(rate, { taxable: sum.taxable + parseUnits(l.lineSubtotal), tax: sum.tax + parseUnits(l.taxAmount) });
  }
  const foreign = d.baseCurrency !== d.currency;
  return {
    kind: "debit_note",
    title: TITLES.debit_note,
    number: d.number,
    date: localDay(d.issuedAt, timeZone),
    status: null,
    seller: { name: d.seller.name ?? "", lines: partyLines(d.seller) },
    billTo: {
      heading: "Supplier",
      name: d.supplier.name,
      lines: nonEmpty([
        d.supplier.address, d.supplier.taxId ? `Tax ID: ${d.supplier.taxId}` : null, d.supplier.contactName,
        [d.supplier.email, d.supplier.phone].filter(Boolean).join(" | "),
      ]),
    },
    shipTo: null,
    meta: [
      ...(d.poNumber ? [["Purchase order", d.poNumber] as [string, string]] : []),
      ["Reason", d.reason.replace(/_/g, " ")],
      ...(foreign ? [["Exchange rate", `1 ${d.currency} = ${d.exchangeRate.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "")} ${d.baseCurrency}`] as [string, string]] : []),
    ],
    columns: [
      { key: "n", label: "#", width: 0.04 },
      { key: "item", label: "Item", width: 0.24, wrap: true },
      { key: "hsn", label: "HSN/SAC", width: 0.09 },
      { key: "batch", label: "Batch / expiry", width: 0.14, wrap: true },
      { key: "qty", label: "Qty", width: 0.08, align: "right" },
      { key: "rate", label: "Rate", width: 0.1, align: "right" },
      { key: "taxable", label: "Taxable", width: 0.11, align: "right" },
      { key: "taxRate", label: "Tax %", width: 0.07, align: "right" },
      { key: "total", label: "Amount", width: 0.13, align: "right" },
    ],
    rows: d.lines.map((l) => ({
      n: String(l.lineNo),
      item: `${l.name} (${l.sku})`,
      hsn: l.hsnSac ?? "",
      batch: l.batchNumber ? `${l.batchNumber}${l.expiryDate ? ` / ${l.expiryDate}` : ""}` : "",
      qty: `${formatQty(l.quantity)}${l.uom !== "ea" ? ` ${l.uom}` : ""}`,
      rate: formatUnitPrice(l.unitCost, d.currency),
      taxable: m(l.lineSubtotal),
      taxRate: formatRate(l.taxRate),
      total: m(l.lineTotal),
    })),
    totals: [
      { label: "Taxable value", value: m(d.subtotal) },
      { label: "Tax", value: m(d.taxTotal) },
      { label: `Debit total (${d.currency})`, value: m(d.grandTotal), strong: true },
      ...(foreign ? [{ label: `Total (${d.baseCurrency})`, value: formatMoney(d.baseGrandTotal, d.baseCurrency, false) }] : []),
    ],
    taxSummary: [...byRate].map(([rate, sum]) => ({ label: `Tax ${rate}`, taxable: m(formatUnits(sum.taxable)), amount: m(formatUnits(sum.tax)) })),
    notes: nonEmpty([d.notes]),
    footer: null,
    qrPayload: null,
  };
}

export type SellerHeader = { name: string; lines: string[] };

function orderParty(order: OrderDetail): { heading: string; name: string; lines: string[] } | null {
  const lines = nonEmpty([formatAddress(order.shippingAddress), order.customerPhone]);
  if (!order.customerName && lines.length === 0) return null;
  return { heading: "Ship to", name: order.customerName ?? "", lines };
}

function orderRef(order: OrderDetail): string {
  return order.orderNumber ?? order.externalOrderId ?? order.id.slice(0, 8);
}

/** Warehouse pick list: SKU, bin, quantity. No prices (warehouse_staff can print it). */
export function picklistDocument(
  order: OrderDetail,
  seller: SellerHeader,
  bins: ReadonlyMap<string, string | null> = new Map()
): DocumentModel {
  return {
    kind: "picklist",
    title: TITLES.picklist,
    number: orderRef(order),
    date: order.placedAt,
    status: null,
    seller,
    billTo: null,
    shipTo: orderParty(order),
    meta: nonEmpty([order.channel]).map((c) => ["Channel", c.replace(/_/g, " ")] as [string, string]).concat(
      order.slaDueAt ? [["Dispatch by", formatDate(order.slaDueAt)]] : [],
      order.externalOrderId ? [["Marketplace order", order.externalOrderId]] : []
    ),
    columns: [
      { key: "n", label: "#", width: 0.05 },
      { key: "sku", label: "SKU", width: 0.2 },
      { key: "item", label: "Item", width: 0.4, wrap: true },
      { key: "bin", label: "Bin", width: 0.13 },
      { key: "qty", label: "Qty", width: 0.1, align: "right" },
      { key: "picked", label: "Picked", width: 0.12, align: "center" },
    ],
    // Combo lines: the bundle row is a heading (nothing to pick); its snapshot components are
    // picked individually, indented under it with their own bin and total quantity.
    rows: order.items.flatMap((i) => [
      {
        n: String(i.lineNo),
        sku: i.sku ?? "",
        item: i.components.length > 0 ? `${i.name} (product)` : i.name,
        bin: i.components.length > 0 ? "" : ((i.productId ? bins.get(i.productId) : null) ?? ""),
        qty: `${formatQty(i.quantity)}${i.uom !== "ea" ? ` ${i.uom}` : ""}`,
        picked: i.components.length > 0 ? "" : "[   ]",
      },
      ...i.components.map((c) => ({
        n: "",
        sku: `  - ${c.sku}`,
        item: `  ${c.name} (${formatQty(c.qtyPerBundle)} per set)`,
        bin: bins.get(c.productId) ?? "",
        qty: `${formatQty(c.totalQty)}${c.uom !== "ea" ? ` ${c.uom}` : ""}`,
        picked: "[   ]",
      })),
    ]),
    totals: [],
    taxSummary: [],
    notes: [],
    footer: null,
    qrPayload: null,
  };
}

/** Packing slip for the parcel: items and quantities only (no prices). */
export function packingSlipDocument(order: OrderDetail, seller: SellerHeader): DocumentModel {
  const units = order.items.reduce((acc, i) => acc + parseUnits(i.quantity), BigInt(0));
  return {
    kind: "packing_slip",
    title: TITLES.packing_slip,
    number: orderRef(order),
    date: order.placedAt,
    status: null,
    seller,
    billTo: null,
    shipTo: orderParty(order),
    meta: nonEmpty([order.carrier]).map((c) => ["Carrier", c] as [string, string]).concat(
      order.trackingNumber ? [["Tracking", order.trackingNumber]] : []
    ),
    columns: [
      { key: "n", label: "#", width: 0.06 },
      { key: "sku", label: "SKU", width: 0.24 },
      { key: "item", label: "Item", width: 0.55, wrap: true },
      { key: "qty", label: "Qty", width: 0.15, align: "right" },
    ],
    rows: order.items.flatMap((i) => [
      { n: String(i.lineNo), sku: i.sku ?? "", item: i.name, qty: formatQty(i.quantity) },
      ...i.components.map((c) => ({
        n: "",
        sku: `  - ${c.sku}`,
        item: `  ${c.name}`,
        qty: formatQty(c.totalQty),
      })),
    ]),
    totals: [{ label: "Total units", value: formatUnits(units), strong: true }],
    taxSummary: [],
    notes: [],
    footer: null,
    qrPayload: null,
  };
}

// ---------------------------------------------------------------------------
// A4 renderer
// ---------------------------------------------------------------------------
const A4 = { w: 595.28, h: 841.89, margin: 40 };

export function renderA4(model: DocumentModel): Uint8Array {
  const doc = new PdfDocument(`${model.title} ${model.number}`);
  const pages: PdfPage[] = [];
  const contentW = A4.w - A4.margin * 2;
  const bottom = A4.h - A4.margin - 30;
  let page = doc.addPage(A4.w, A4.h);
  pages.push(page);
  let y = A4.margin;

  // Header
  page.text(A4.margin, y + 14, model.seller.name, { size: 14, font: "bold" });
  page.text(A4.w - A4.margin, y + 14, model.title, { size: 15, font: "bold", align: "right" });
  let sy = y + 30;
  for (const l of model.seller.lines.flatMap((s) => wrapText(s, contentW * 0.55, 8.5))) {
    page.text(A4.margin, sy, l, { size: 8.5, gray: 0.3 });
    sy += 11;
  }
  let ry = y + 30;
  const right = (label: string, value: string) => {
    page.text(A4.w - A4.margin - 120, ry, label, { size: 8.5, gray: 0.4, align: "right" });
    page.text(A4.w - A4.margin, ry, value, { size: 8.5, font: "bold", align: "right" });
    ry += 12;
  };
  right("Number", model.number);
  if (model.date) right("Date", formatDate(model.date));
  if (model.status) right("Status", model.status);
  y = Math.max(sy, ry) + 10;
  page.line(A4.margin, y, A4.w - A4.margin, y);
  y += 14;

  // Parties
  const parties = [model.billTo, model.shipTo].filter((p): p is NonNullable<typeof p> => !!p);
  if (parties.length) {
    let maxY = y;
    parties.forEach((p, idx) => {
      const x = A4.margin + idx * (contentW / 2);
      let py = y;
      page.text(x, py, p.heading.toUpperCase(), { size: 7.5, font: "bold", gray: 0.45 });
      py += 12;
      page.text(x, py, p.name, { size: 10, font: "bold" });
      py += 12;
      for (const l of p.lines.flatMap((s) => wrapText(s, contentW / 2 - 12, 8.5))) {
        page.text(x, py, l, { size: 8.5 });
        py += 11;
      }
      maxY = Math.max(maxY, py);
    });
    y = maxY + 6;
  }

  // Meta grid (two columns)
  if (model.meta.length) {
    model.meta.forEach(([label, value], i) => {
      const x = A4.margin + (i % 2) * (contentW / 2);
      if (i % 2 === 0 && i > 0) y += 12;
      page.text(x, y, `${label}:`, { size: 8.5, gray: 0.4 });
      page.text(x + 80, y, wrapText(value, contentW / 2 - 90, 8.5)[0], { size: 8.5 });
    });
    y += 18;
  }

  // Table
  const cols = model.columns.map((c) => ({ ...c, w: c.width * contentW }));
  const drawHeader = () => {
    page.rect(A4.margin, y - 10, contentW, 15, 0.93);
    let x = A4.margin;
    for (const c of cols) {
      const tx = c.align === "right" ? x + c.w - 4 : c.align === "center" ? x + c.w / 2 : x + 4;
      page.text(tx, y, c.label, { size: 8, font: "bold", align: c.align });
      x += c.w;
    }
    y += 14;
  };
  const newPage = () => {
    page = doc.addPage(A4.w, A4.h);
    pages.push(page);
    y = A4.margin + 10;
    page.text(A4.margin, y, `${model.title} ${model.number} (continued)`, { size: 8.5, gray: 0.4 });
    y += 20;
    drawHeader();
  };
  drawHeader();
  for (const [rowIndex, row] of model.rows.entries()) {
    const image = model.images?.[rowIndex] ?? null;
    const cellLines = cols.map((c) => (c.wrap ? wrapText(row[c.key] ?? "", c.w - 8, 8.5) : [row[c.key] ?? ""]));
    const height = Math.max(Math.max(...cellLines.map((l) => l.length)) * 11 + 4, image ? 40 : 0);
    if (y + height > bottom) newPage();
    let x = A4.margin;
    cols.forEach((c, ci) => {
      if (c.key === "image" && image) page.image(x + 2, y - 7, c.w - 6, 34, image);
      const tx = c.align === "right" ? x + c.w - 4 : c.align === "center" ? x + c.w / 2 : x + 4;
      cellLines[ci].forEach((l, li) => page.text(tx, y + li * 11, l, { size: 8.5, align: c.align }));
      x += c.w;
    });
    y += height;
    page.line(A4.margin, y - 8, A4.w - A4.margin, y - 8, 0.3, 0.85);
  }
  y += 6;

  // Totals (right) + tax summary (left)
  const blockH = Math.max(model.totals.length * 14, model.taxSummary.length * 12 + 14) + 10;
  if (y + blockH > bottom) newPage();
  const ty0 = y;
  if (model.taxSummary.length) {
    page.text(A4.margin, y, "Tax summary", { size: 8, font: "bold", gray: 0.4 });
    let ty = y + 13;
    for (const t of model.taxSummary) {
      page.text(A4.margin, ty, t.label, { size: 8 });
      page.text(A4.margin + 150, ty, t.taxable, { size: 8, align: "right" });
      page.text(A4.margin + 230, ty, t.amount, { size: 8, align: "right" });
      ty += 12;
    }
  }
  let ty = ty0;
  for (const t of model.totals) {
    const font: PdfFont = t.strong ? "bold" : "regular";
    page.text(A4.w - A4.margin - 110, ty, t.label, { size: 9, font, align: "right" });
    page.text(A4.w - A4.margin, ty, t.value, { size: 9, font, align: "right" });
    ty += 14;
  }
  y = Math.max(ty, ty0 + model.taxSummary.length * 12 + 14) + 10;

  if (model.upiQr) {
    const { matrix, caption } = model.upiQr;
    const size = 96;
    if (y + size + 12 > bottom) newPage();
    // Four modules of white on every side: the page margin on the left, this gap elsewhere.
    page.matrix(A4.margin + 4, y, size, matrix);
    caption.forEach((line, i) => page.text(A4.margin + size + 24, y + 34 + i * 14, wrapText(line, contentW - size - 30, 9)[0], { size: 9, font: i === 0 ? "bold" : "regular" }));
    y += size + 24;
  }

  const tail = [
    ...model.notes,
    ...(model.qrPayload ? [`ZATCA QR (TLV, base64): ${model.qrPayload}`] : []),
    ...(model.footer ? [model.footer] : []),
  ];
  for (const n of tail.flatMap((s) => wrapText(s, contentW, 8))) {
    if (y > bottom) newPage();
    page.text(A4.margin, y, n, { size: 8, gray: 0.35 });
    y += 11;
  }

  pages.forEach((p, i) => {
    p.text(A4.w - A4.margin, A4.h - A4.margin + 10, `Page ${i + 1} of ${pages.length}`, { size: 7.5, gray: 0.5, align: "right" });
    if (model.status === "VOID") p.text(A4.w / 2, A4.h / 2, "VOID", { size: 72, font: "bold", gray: 0.85, align: "center" });
  });
  return doc.toBytes();
}

// ---------------------------------------------------------------------------
// 80 mm thermal renderer (single long page)
// ---------------------------------------------------------------------------
const THERMAL_W = 226.77;
const T_MARGIN = 8;

type TLine = { text: string; font?: PdfFont; align?: TextAlign; size?: number; right?: string; rule?: boolean };

export function renderThermal(model: DocumentModel): Uint8Array {
  const width = THERMAL_W - T_MARGIN * 2;
  const lines: TLine[] = [];
  const wrapped = (text: string, opts: Omit<TLine, "text"> = {}) => {
    for (const l of wrapText(text, width, opts.size ?? 7.5, opts.font)) lines.push({ ...opts, text: l });
  };
  wrapped(model.seller.name, { font: "bold", align: "center", size: 10 });
  for (const s of model.seller.lines) wrapped(s, { align: "center" });
  lines.push({ text: "", rule: true });
  wrapped(model.title, { font: "bold", align: "center", size: 9 });
  lines.push({ text: model.number, right: formatDate(model.date) });
  if (model.status) wrapped(model.status, { font: "bold", align: "center" });
  for (const [k, v] of model.meta) wrapped(`${k}: ${v}`);
  if (model.billTo) wrapped(`${model.billTo.heading}: ${model.billTo.name}`);
  lines.push({ text: "", rule: true });
  for (const row of model.rows) {
    wrapped(row.item ?? row.sku ?? "", { font: "bold" });
    const qty = row.qty ?? "";
    const rate = row.rate ? ` x ${row.rate}` : "";
    if (row.hsn) wrapped(`  HSN/SAC ${row.hsn}`);
    lines.push({ text: `  ${qty}${rate}${row.taxRate ? `  (${row.taxRate})` : ""}`, right: row.total ?? "" });
  }
  lines.push({ text: "", rule: true });
  for (const t of model.totals) lines.push({ text: t.label, right: t.value, font: t.strong ? "bold" : "regular" });
  if (model.taxSummary.length) {
    lines.push({ text: "", rule: true });
    for (const t of model.taxSummary) lines.push({ text: `${t.label} on ${t.taxable}`, right: t.amount });
  }
  for (const n of model.notes) wrapped(n);
  if (model.qrPayload) wrapped(`ZATCA QR: ${model.qrPayload}`, { size: 6 });
  if (model.footer) wrapped(model.footer, { align: "center" });

  const lineH = 10;
  const qrSize = 110;
  const upi = model.upiQr;
  const height = T_MARGIN * 2 + lines.length * lineH + 10 + (upi ? qrSize + 24 + upi.caption.length * lineH : 0);
  const doc = new PdfDocument(`${model.title} ${model.number}`);
  const page = doc.addPage(THERMAL_W, height);
  let y = T_MARGIN + 8;
  for (const l of lines) {
    if (l.rule) {
      page.line(T_MARGIN, y - 4, THERMAL_W - T_MARGIN, y - 4, 0.4, 0.6);
    } else {
      const size = l.size ?? 7.5;
      const x = l.align === "center" ? THERMAL_W / 2 : l.align === "right" ? THERMAL_W - T_MARGIN : T_MARGIN;
      let text = l.text;
      if (l.right) {
        const budget = width - textWidth(l.right, size, l.font) - 6;
        text = wrapText(text, Math.max(budget, 20), size, l.font)[0];
        page.text(THERMAL_W - T_MARGIN, y, l.right, { size, font: l.font, align: "right" });
      }
      page.text(x, y, text, { size, font: l.font, align: l.align });
    }
    y += lineH;
  }
  if (upi) {
    page.matrix((THERMAL_W - qrSize) / 2, y + 6, qrSize, upi.matrix);
    y += qrSize + 24;
    upi.caption.forEach((line, i) => {
      page.text(THERMAL_W / 2, y, wrapText(line, width, 7.5)[0], { size: 7.5, font: i === 0 ? "bold" : "regular", align: "center" });
      y += lineH;
    });
  }
  return doc.toBytes();
}

export function renderDocument(model: DocumentModel, format: "a4" | "thermal"): Uint8Array {
  return format === "thermal" ? renderThermal(model) : renderA4(model);
}

/** Safe ASCII download name: "INV-000123.pdf". */
export function documentFileName(model: Pick<DocumentModel, "kind" | "number">): string {
  const base = `${model.kind}-${model.number}`.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 100);
  return `${base}.pdf`;
}
