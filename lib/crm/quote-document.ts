/**
 * Quotation PDF model. Its only input is the buyer DTO, which has no cost, margin or internal-note
 * field, so neither the staff nor the public PDF can print one. Pure, node-testable.
 */
import { formatMoney, formatQty, localDay, type DocumentColumn, type DocumentModel } from "../documents/render.ts";
import type { PdfImage } from "../documents/pdf-image.ts";
import { formatUnits, parseUnits } from "../money/decimal.ts";
import { formatAddress, formatSupportContact } from "../orders/dto.ts";

import type { BuyerQuoteDto } from "./dto.ts";

const ZERO = BigInt(0);
const present = (xs: (string | null | undefined | false)[]): string[] => xs.filter((x): x is string => !!x && x.trim() !== "");

export function quotationDocument(
  q: BuyerQuoteDto,
  opts: { timeZone?: string; images?: ReadonlyMap<number, PdfImage>; label?: string } = {}
): DocumentModel {
  const tz = opts.timeZone ?? "UTC";
  const gst = q.taxRegime === "IN_GST";
  const mrp = q.showMrp && q.lines.some((l) => l.mrp !== null);
  const images = opts.images ?? new Map<number, PdfImage>();
  const fixed: DocumentColumn[] = [
    ...(gst ? [{ key: "hsn", label: "HSN/SAC", width: 0.08 }] : []),
    { key: "qty", label: "Qty", width: 0.07, align: "right" },
    ...(mrp ? [{ key: "mrp", label: "MRP", width: 0.1, align: "right" as const }] : []),
    { key: "rate", label: "Your price", width: 0.11, align: "right" },
    { key: "disc", label: "Disc.", width: 0.08, align: "right" },
    { key: "taxRate", label: "Tax %", width: 0.07, align: "right" },
    { key: "total", label: "Amount", width: 0.14, align: "right" },
  ];
  const lead: DocumentColumn[] = [
    { key: "n", label: "#", width: 0.04 },
    ...(images.size ? [{ key: "image", label: "", width: 0.08 }] : []),
  ];
  const used = [...lead, ...fixed].reduce((sum, c) => sum + c.width, 0);
  const m = (v: string) => formatMoney(v, q.currency, false);

  const totals: DocumentModel["totals"] = [{ label: "Taxable value", value: m(q.subtotal) }];
  if (parseUnits(q.discountTotal) !== ZERO) totals.push({ label: "Discount (incl. above)", value: m(q.discountTotal) });
  const byCode = new Map<string, bigint>();
  for (const b of q.taxBreakdown) byCode.set(b.code, (byCode.get(b.code) ?? ZERO) + parseUnits(b.amount));
  for (const [code, amount] of byCode) totals.push({ label: code, value: m(formatUnits(amount)) });
  if (parseUnits(q.roundingAdjustment) !== ZERO) totals.push({ label: "Rounding", value: m(q.roundingAdjustment) });
  totals.push({ label: `Total (${q.currency})`, value: m(q.grandTotal), strong: true });

  const shipTo = formatAddress(q.shippingAddress);
  const meta: [string, string][] = [["Revision", `v${q.revision}`]];
  const validUntil = localDay(q.expiresAt, tz);
  if (validUntil) meta.push(["Valid until", validUntil]);
  if (q.placeOfSupply) meta.push(["Place of supply", q.placeOfSupply]);
  if (q.reverseCharge) meta.push(["Reverse charge", "Yes - tax payable by recipient"]);

  return {
    kind: "quotation",
    title: "QUOTATION",
    number: q.quoteNumber,
    date: localDay(q.sentAt, tz),
    status: opts.label ?? (q.state === "accepted" ? "ACCEPTED" : null),
    seller: {
      name: q.seller.name,
      lines: present([
        q.seller.legalName !== q.seller.name && q.seller.legalName,
        formatAddress(q.seller.address) || q.seller.countryCode,
        q.seller.taxId && `Tax ID: ${q.seller.taxId}`,
        formatSupportContact(q.seller),
      ]),
    },
    billTo: {
      heading: "Quotation for",
      name: q.buyer.name ?? "",
      lines: present([formatAddress(q.billingAddress), q.buyer.taxId && `Tax ID: ${q.buyer.taxId}`, q.buyer.email, q.buyer.phone]),
    },
    shipTo: shipTo ? { heading: "Deliver to", name: q.buyer.name ?? "", lines: [shipTo] } : null,
    meta,
    columns: [...lead, { key: "item", label: "Item", width: 1 - used, wrap: true }, ...fixed],
    rows: q.lines.map((l) => ({
      n: String(l.lineNo),
      item: l.sku ? `${l.description} (${l.sku})` : l.description,
      hsn: l.hsnSac ?? "",
      qty: `${formatQty(l.quantity)}${l.uom !== "ea" ? ` ${l.uom}` : ""}`,
      mrp: l.mrp ? m(l.mrp) : "",
      rate: m(l.unitPrice),
      disc: parseUnits(l.discount) === ZERO ? "" : m(l.discount),
      taxRate: `${formatQty(l.taxRate)}%`,
      total: m(l.lineTotal),
    })),
    images: images.size ? q.lines.map((l) => images.get(l.lineNo) ?? null) : undefined,
    totals,
    taxSummary: q.taxBreakdown.map((b) => ({
      label: `${b.code} ${formatQty(b.rate)}%`,
      taxable: m(b.taxableValue),
      amount: m(b.amount),
    })),
    notes: present([
      q.pricesIncludeTax && "Unit prices include tax.",
      q.buyerNotes,
      q.terms && `Terms: ${q.terms}`,
      "This is a quotation, not a tax invoice or a demand for payment.",
    ]),
    footer: q.seller.footer,
    qrPayload: null,
  };
}
