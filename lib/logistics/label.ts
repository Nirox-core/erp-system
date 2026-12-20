/**
 * Printable logistics documents: shipping label (4x6 in thermal or A4), handover manifest and the
 * multi-carton packing slip. Pure, node-testable. No prices or costs are printed except the cash the
 * driver must collect.
 */
import type { CourierShipment, ManifestInput, Party } from "../../adapters/courier/types.ts";
import { PdfDocument, wrapText, type PdfPage } from "../documents/pdf.ts";
import { formatUnits, parseUnits } from "../money/decimal.ts";

import { code128Widths } from "./code128.ts";

const A4 = { w: 595.28, h: 841.89 } as const;
const THERMAL = { w: 288, h: 432 } as const;

/** Centred barcode; narrow bars never go below 0.75 pt (about 2 dots on a 203 dpi printer). */
function drawBarcode(page: PdfPage, x: number, y: number, maxWidth: number, height: number, value: string): void {
  const widths = code128Widths(value);
  const modules = widths.reduce((a, b) => a + b, 0);
  const unit = Math.min(Math.max(Math.floor((maxWidth / modules) * 4) / 4, 0.75), 2);
  let left = x + (maxWidth - modules * unit) / 2;
  widths.forEach((w, i) => {
    if (i % 2 === 0) page.rect(left, y, w * unit, height, 0);
    left += w * unit;
  });
}

const decimal = (v: string): string => formatUnits(parseUnits(v));

function partyLines(p: Party): string[] {
  return [p.line1, p.line2, [p.city, p.region].filter(Boolean).join(", "), [p.postalCode, p.countryCode].filter(Boolean).join(" ")].filter(
    (v): v is string => !!v
  );
}

function drawLabel(page: PdfPage, x: number, y: number, s: CourierShipment, boxIndex: number, sandbox: boolean): void {
  const w = THERMAL.w - 20;
  const box = s.boxes[boxIndex];
  const awb = s.awb ?? "";
  const boxAwb = box?.childAwb ?? awb;
  let at = y + 14;
  if (sandbox) {
    page.text(x + w / 2, at, "TEST LABEL - DO NOT SHIP", { size: 9, font: "bold", align: "center", gray: 0.35 });
    at += 14;
  }
  page.text(x, at + 4, (s.carrier ?? "Carrier").slice(0, 28), { size: 14, font: "bold" });
  page.text(x + w, at + 4, (s.serviceName ?? "").slice(0, 30), { size: 8, align: "right" });
  at += 14;
  page.line(x, at, x + w, at, 1, 0);
  drawBarcode(page, x, at + 8, w, 52, boxAwb);
  page.text(x + w / 2, at + 74, boxAwb, { size: 12, font: "mono", align: "center" });
  at += 84;
  page.line(x, at, x + w, at, 1, 0);

  page.text(x, at + 12, "SHIP TO", { size: 7, font: "bold", gray: 0.3 });
  at += 26;
  page.text(x, at, s.to.name.slice(0, 40), { size: 12, font: "bold" });
  at += 13;
  for (const line of partyLines(s.to).flatMap((l) => wrapText(l, w, 10)).slice(0, 6)) {
    page.text(x, at, line, { size: 10 });
    at += 12;
  }
  if (s.to.phone) {
    page.text(x, at, `Phone: ${s.to.phone}`, { size: 10 });
    at += 12;
  }

  const base = y + THERMAL.h - 142;
  page.line(x, base, x + w, base, 1, 0);
  const cod = s.paymentMode === "cod" && parseUnits(s.codAmount) > BigInt(0);
  page.text(x, base + 20, cod ? `COLLECT CASH  ${s.currency ?? ""} ${decimal(s.codAmount)}` : "PREPAID - DO NOT COLLECT", { size: 13, font: "bold" });
  page.text(x, base + 36, `Order ${s.orderNumber}`.slice(0, 46), { size: 9 });
  page.text(x + w, base + 36, `Carton ${boxIndex + 1} of ${Math.max(s.boxes.length, 1)}`, { size: 9, font: "bold", align: "right" });
  const dims = box?.lengthCm && box.widthCm && box.heightCm ? `  ${decimal(box.lengthCm)} x ${decimal(box.widthCm)} x ${decimal(box.heightCm)} cm` : "";
  page.text(x, base + 50, box ? `${decimal(box.weightKg)} kg${dims}` : "", { size: 9 });
  if (s.boxes.length > 1) page.text(x + w, base + 50, `Master ${awb}`, { size: 8, align: "right" });
  if (s.ewayBillNumber) page.text(x, base + 64, `E-Way Bill ${s.ewayBillNumber}`, { size: 9, font: "bold" });
  page.line(x, base + 72, x + w, base + 72, 0.5, 0.4);
  page.text(x, base + 84, "IF UNDELIVERED, RETURN TO", { size: 7, font: "bold", gray: 0.3 });
  page.text(x, base + 96, s.from.name.slice(0, 46), { size: 9, font: "bold" });
  wrapText(partyLines(s.from).join(", "), w, 8)
    .slice(0, 3)
    .forEach((line, i) => page.text(x, base + 107 + i * 10, line, { size: 8 }));
}

export function renderShippingLabel(shipment: CourierShipment, opts: { sandbox: boolean }): Uint8Array {
  if (!shipment.awb) throw new RangeError("Shipment has no AWB");
  const doc = new PdfDocument(`Label ${shipment.awb}`);
  const count = Math.max(shipment.boxes.length, 1);
  for (let i = 0; i < count; i += 1) {
    if (shipment.labelFormat === "thermal_4x6") {
      drawLabel(doc.addPage(THERMAL.w, THERMAL.h), 10, 0, shipment, i, opts.sandbox);
    } else {
      // Four labels per A4 sheet would shrink the barcode below scanner limits: one per page.
      const page = doc.addPage(A4.w, A4.h);
      drawLabel(page, 40, 40, shipment, i, opts.sandbox);
      page.line(30, 40, 30 + THERMAL.w, 40);
      page.line(30, 40 + THERMAL.h, 30 + THERMAL.w, 40 + THERMAL.h);
      page.line(30, 40, 30, 40 + THERMAL.h);
      page.line(30 + THERMAL.w, 40, 30 + THERMAL.w, 40 + THERMAL.h);
    }
  }
  return doc.toBytes();
}

const PAGE_BOTTOM = A4.h - 60;

export function renderManifest(m: ManifestInput): Uint8Array {
  const doc = new PdfDocument(`Manifest ${m.manifestNumber}`);
  const cols = { n: 40, awb: 62, order: 220, dest: 330, boxes: 440, weight: 490, cod: 555 };
  let page!: PdfPage;
  let y = 0;
  const start = () => {
    page = doc.addPage(A4.w, A4.h);
    y = 50;
    if (m.sandbox) page.text(A4.w - 40, 34, "SANDBOX - TEST DOCUMENT", { size: 8, font: "bold", align: "right", gray: 0.45 });
    page.text(40, y, "Handover manifest", { size: 16, font: "bold" });
    page.text(A4.w - 40, y, m.manifestNumber, { size: 12, font: "mono", align: "right" });
    page.text(40, y + 18, [m.sellerName, m.location].filter(Boolean).join(" - ").slice(0, 90), { size: 9 });
    page.text(40, y + 31, `Carrier: ${m.carrier}`.slice(0, 80), { size: 9 });
    page.text(A4.w - 40, y + 31, m.createdAt, { size: 9, align: "right" });
    y += 52;
    page.rect(40, y - 11, A4.w - 80, 16, 0.92);
    const head = { size: 8, font: "bold" } as const;
    page.text(cols.n, y, "#", head);
    page.text(cols.awb, y, "AWB / LR", head);
    page.text(cols.order, y, "Order", head);
    page.text(cols.dest, y, "Destination", head);
    page.text(cols.boxes + 30, y, "Cartons", { ...head, align: "right" });
    page.text(cols.weight + 18, y, "Kg", { ...head, align: "right" });
    page.text(cols.cod, y, "Collect", { ...head, align: "right" });
    y += 18;
  };
  start();
  let boxes = 0;
  let weight = BigInt(0);
  m.shipments.forEach((s, i) => {
    if (y > PAGE_BOTTOM) start();
    const cod = parseUnits(s.codAmount);
    page.text(cols.n, y, String(i + 1), { size: 8 });
    page.text(cols.awb, y, s.awb.slice(0, 32), { size: 8, font: "mono" });
    page.text(cols.order, y, s.orderNumber.slice(0, 22), { size: 8 });
    page.text(cols.dest, y, s.destination.slice(0, 24), { size: 8 });
    page.text(cols.boxes + 30, y, String(s.boxes), { size: 8, align: "right" });
    page.text(cols.weight + 18, y, decimal(s.weightKg), { size: 8, align: "right" });
    page.text(cols.cod, y, cod > BigInt(0) ? `${s.currency ?? ""} ${formatUnits(cod)}` : "-", { size: 8, align: "right" });
    page.line(40, y + 5, A4.w - 40, y + 5, 0.4, 0.85);
    y += 16;
    boxes += s.boxes;
    weight += parseUnits(s.weightKg);
  });
  if (y > PAGE_BOTTOM - 90) start();
  y += 8;
  page.text(40, y, `Shipments: ${m.shipments.length}    Cartons: ${boxes}    Weight: ${formatUnits(weight)} kg`, { size: 10, font: "bold" });
  y += 60;
  for (const [x, label] of [[40, "Handed over by (name, signature)"], [320, "Received by driver (name, vehicle, signature)"]] as const) {
    page.line(x, y, x + 230, y, 0.6, 0.3);
    page.text(x, y + 12, label, { size: 8, gray: 0.35 });
  }
  return doc.toBytes();
}

export type PackingSlipBox = {
  number: number;
  weightKg: string;
  lengthCm: string | null;
  widthCm: string | null;
  heightCm: string | null;
  childAwb: string | null;
  contents: { sku: string | null; name: string; quantity: string }[];
};
export type PackingSlipInput = {
  orderNumber: string;
  awb: string | null;
  carrier: string | null;
  lrNumber: string | null;
  vehicleNumber: string | null;
  ewayBillNumber: string | null;
  ewayBillValidUntil: string | null;
  sellerName: string;
  to: Party;
  boxes: PackingSlipBox[];
};

/** One section per carton; what is packed where, no prices. */
export function renderPackingSlip(m: PackingSlipInput): Uint8Array {
  const doc = new PdfDocument(`Packing slip ${m.orderNumber}`);
  let page = doc.addPage(A4.w, A4.h);
  let y = 50;
  const room = (needed: number) => {
    if (y + needed <= PAGE_BOTTOM + 20) return;
    page = doc.addPage(A4.w, A4.h);
    y = 50;
  };
  page.text(40, y, "Packing slip", { size: 16, font: "bold" });
  page.text(A4.w - 40, y, `Order ${m.orderNumber}`.slice(0, 50), { size: 11, align: "right" });
  y += 18;
  page.text(40, y, m.sellerName.slice(0, 80), { size: 9 });
  const refs = [
    m.awb ? `AWB ${m.awb}` : null,
    m.carrier ? `Carrier ${m.carrier}` : null,
    m.lrNumber ? `LR ${m.lrNumber}` : null,
    m.vehicleNumber ? `Vehicle ${m.vehicleNumber}` : null,
    m.ewayBillNumber ? `E-Way Bill ${m.ewayBillNumber}${m.ewayBillValidUntil ? ` (valid until ${m.ewayBillValidUntil})` : ""}` : null,
  ].filter((v): v is string => v !== null);
  for (const line of wrapText(refs.join("   "), A4.w - 80, 9)) {
    y += 13;
    page.text(40, y, line, { size: 9 });
  }
  y += 22;
  page.text(40, y, "Ship to", { size: 8, font: "bold", gray: 0.35 });
  for (const line of [m.to.name, ...partyLines(m.to)].flatMap((l) => wrapText(l, A4.w - 80, 10))) {
    y += 13;
    page.text(40, y, line, { size: 10 });
  }
  y += 20;
  for (const box of m.boxes) {
    room(50);
    page.rect(40, y - 11, A4.w - 80, 17, 0.92);
    const dims = box.lengthCm && box.widthCm && box.heightCm ? `, ${decimal(box.lengthCm)} x ${decimal(box.widthCm)} x ${decimal(box.heightCm)} cm` : "";
    page.text(46, y, `Carton ${box.number} of ${m.boxes.length}`, { size: 10, font: "bold" });
    page.text(200, y, `${decimal(box.weightKg)} kg${dims}`, { size: 9 });
    if (box.childAwb) page.text(A4.w - 46, y, box.childAwb, { size: 9, font: "mono", align: "right" });
    y += 18;
    if (box.contents.length === 0) {
      page.text(46, y, "Contents not listed", { size: 9, gray: 0.45 });
      y += 14;
    }
    for (const item of box.contents) {
      room(16);
      page.text(46, y, (item.sku ?? "-").slice(0, 26), { size: 9, font: "mono" });
      page.text(200, y, item.name.slice(0, 60), { size: 9 });
      page.text(A4.w - 46, y, decimal(item.quantity), { size: 9, align: "right" });
      y += 14;
    }
    y += 12;
  }
  return doc.toBytes();
}
