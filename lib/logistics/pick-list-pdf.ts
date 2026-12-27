/** Combined pick list on A4, black and white. Prints no price, cost or total. */
import { PdfDocument, wrapText, type PdfPage } from "../documents/pdf.ts";

import type { CombinedPickList } from "./pick-pack-dto.ts";

const A4 = { w: 595.28, h: 841.89 } as const;
const LEFT = 40;
const RIGHT = A4.w - 40;
const BOTTOM = A4.h - 50;
const COLS = { bin: LEFT + 4, sku: 100, barcode: 270, batch: 365, expiry: 455, qty: 535, tick: 545 } as const;

export function renderCombinedPickList(list: Pick<CombinedPickList, "number" | "status" | "warehouseCode" | "warehouseName" | "createdAt" | "orders" | "lines" | "manualItems" | "associatedItems">): Uint8Array {
  const doc = new PdfDocument(`Pick list ${list.number}`);
  let page!: PdfPage;
  let y = 0;
  const start = () => {
    page = doc.addPage(A4.w, A4.h);
    y = 50;
    page.text(LEFT, y, "Combined pick list", { size: 16, font: "bold" });
    page.text(RIGHT, y, list.number, { size: 12, font: "mono", align: "right" });
    page.text(LEFT, y + 17, `${list.warehouseCode} - ${list.warehouseName}`.slice(0, 80), { size: 9 });
    page.text(RIGHT, y + 17, `Page ${doc.pageCount}   ${list.createdAt.slice(0, 10)}${list.status === "open" ? "" : `   ${list.status.toUpperCase()}`}`, { size: 9, align: "right" });
    y += 38;
    page.rect(LEFT, y - 11, RIGHT - LEFT, 16, 0.92);
    const head = { size: 8, font: "bold" } as const;
    page.text(COLS.bin, y, "Bin", head);
    page.text(COLS.sku, y, "SKU / item", head);
    page.text(COLS.barcode, y, "Barcode", head);
    page.text(COLS.batch, y, "Batch", head);
    page.text(COLS.expiry, y, "Expiry", head);
    page.text(COLS.qty, y, "Qty", { ...head, align: "right" });
    y += 17;
  };
  const room = (height: number) => {
    if (y + height > BOTTOM) start();
  };
  start();
  const active = list.orders.filter((o) => !o.excluded);
  for (const line of wrapText(`Orders (${active.length}): ${active.map((o) => o.orderNumber).join(", ") || "-"}`, RIGHT - LEFT, 8)) {
    room(11);
    page.text(LEFT, y, line, { size: 8 });
    y += 11;
  }
  const gone = list.orders.filter((o) => o.excluded);
  if (gone.length > 0) {
    for (const line of wrapText(`Do not pick (cancelled or returned): ${gone.map((o) => o.orderNumber).join(", ")}`, RIGHT - LEFT, 8, "bold")) {
      room(11);
      page.text(LEFT, y, line, { size: 8, font: "bold" });
      y += 11;
    }
  }
  y += 8;

  for (const l of list.lines) {
    const sku = wrapText(l.sku, COLS.barcode - COLS.sku - 8, 9, "bold");
    const name = wrapText(l.name, COLS.barcode - COLS.sku - 8, 8).slice(0, 2);
    const barcode = wrapText(l.barcode ?? "-", COLS.batch - COLS.barcode - 6, 8, "mono");
    const batch = wrapText(l.batchNumber ?? "-", COLS.expiry - COLS.batch - 6, 8, "mono");
    const bin = wrapText(l.binCode ?? "-", COLS.sku - COLS.bin - 6, 9, "bold");
    const orders = wrapText(l.orders.map((o) => `${o.orderNumber} x ${o.quantity}`).join("   "), RIGHT - COLS.sku, 8);
    const height = Math.max((sku.length + name.length) * 10, barcode.length * 10, batch.length * 10, bin.length * 10);
    room(height + 14);
    bin.forEach((v, i) => page.text(COLS.bin, y + i * 10, v, { size: 9, font: "bold" }));
    sku.forEach((v, i) => page.text(COLS.sku, y + i * 10, v, { size: 9, font: "bold" }));
    name.forEach((v, i) => page.text(COLS.sku, y + (sku.length + i) * 10, v, { size: 8 }));
    barcode.forEach((v, i) => page.text(COLS.barcode, y + i * 10, v, { size: 8, font: "mono" }));
    batch.forEach((v, i) => page.text(COLS.batch, y + i * 10, v, { size: 8, font: "mono" }));
    page.text(COLS.expiry, y, l.expiryDate ?? "-", { size: 8, font: "mono" });
    page.text(COLS.qty, y, l.totalQty, { size: 11, font: "bold", align: "right" });
    page.rect(COLS.tick, y - 8, 10, 10, 0);
    page.rect(COLS.tick + 0.8, y - 7.2, 8.4, 8.4, 1);
    y += height;
    if (l.reservedBatchExpired) {
      room(12);
      page.text(COLS.sku, y, "EXPIRED BATCH - DO NOT PACK. Ask a manager to reallocate the order.", { size: 8, font: "bold" });
      y += 11;
    }
    for (const v of orders) {
      room(11);
      page.text(COLS.sku, y, v, { size: 8, gray: 0.25 });
      y += 10;
    }
    page.line(LEFT, y - 4, RIGHT, y - 4, 0.4, 0.8);
    y += 9;
  }
  if (list.lines.length === 0 && list.manualItems.length === 0) {
    page.text(LEFT, y, "Nothing to pick.", { size: 9 });
    y += 14;
  }
  if (list.manualItems.length > 0) {
    room(40);
    y += 6;
    page.text(LEFT, y, "Items without a catalog product", { size: 10, font: "bold" });
    y += 14;
    for (const m of list.manualItems) {
      const text = wrapText(`${m.quantity} x ${m.name}${m.sku ? ` (${m.sku})` : ""} - order ${m.orderNumber}`, RIGHT - LEFT, 8);
      room(text.length * 10 + 4);
      text.forEach((v, i) => page.text(LEFT, y + i * 10, v, { size: 8 }));
      y += text.length * 10 + 4;
    }
  }
  if (list.associatedItems.length > 0) {
    room(40);
    y += 6;
    page.text(LEFT, y, "Take along for packing (no scan needed)", { size: 10, font: "bold" });
    y += 14;
    for (const a of list.associatedItems) {
      const text = wrapText(`${a.quantityNeeded} x ${a.name} (${a.sku})`, RIGHT - LEFT, 8);
      room(text.length * 10 + 4);
      text.forEach((v, i) => page.text(LEFT, y + i * 10, v, { size: 8 }));
      y += text.length * 10 + 4;
    }
  }
  return doc.toBytes();
}
