/**
 * Warehouse 4 × 6 in item sheet. Cost-blind: no price, tax, margin or cost field is accepted or printed.
 */
import { PdfDocument, wrapText } from "../documents/pdf.ts";
import type { PdfImage } from "../documents/pdf-image.ts";

import { LABEL_HEIGHT_PT, LABEL_WIDTH_PT } from "./label-crop.ts";

export type ItemSheetLine = {
  sku: string;
  name: string;
  quantity: string;
  binCode: string | null;
  thumbnail?: PdfImage | null;
};

export type ItemSheetAssociated = {
  sku: string;
  name: string;
  quantity: string;
};

export type ItemSheetInput = {
  orderNumber: string;
  storeName: string;
  dispatchBy: string | null;
  batchPosition: string | null;
  lines: readonly ItemSheetLine[];
  associated: readonly ItemSheetAssociated[];
};

const LEFT = 10;
const RIGHT = LABEL_WIDTH_PT - 10;

export function renderItemSheet(input: ItemSheetInput): Uint8Array {
  const doc = new PdfDocument(`Item sheet ${input.orderNumber}`);
  const page = doc.addPage(LABEL_WIDTH_PT, LABEL_HEIGHT_PT);
  let y = 18;
  page.text(LEFT, y, "ITEM SHEET", { size: 9, font: "bold" });
  if (input.batchPosition) page.text(RIGHT, y, input.batchPosition, { size: 9, font: "bold", align: "right" });
  y += 16;
  page.text(LEFT, y, input.orderNumber, { size: 12, font: "mono" });
  y += 14;
  page.text(LEFT, y, input.storeName, { size: 9 });
  y += 12;
  if (input.dispatchBy) {
    page.text(LEFT, y, `Dispatch by ${input.dispatchBy}`, { size: 8 });
    y += 12;
  }
  page.line(LEFT, y, RIGHT, y);
  y += 10;

  for (const line of input.lines) {
    if (y > LABEL_HEIGHT_PT - 70) break;
    if (line.thumbnail) {
      page.image(LEFT, y, 36, 36, line.thumbnail);
    }
    const textLeft = line.thumbnail ? LEFT + 42 : LEFT;
    page.text(RIGHT, y + 4, line.quantity, { size: 18, font: "bold", align: "right" });
    page.text(textLeft, y + 2, line.sku, { size: 9, font: "mono" });
    const nameLines = wrapText(line.name, RIGHT - textLeft - 36, 8);
    page.text(textLeft, y + 14, nameLines[0] ?? "", { size: 8 });
    if (line.binCode) page.text(textLeft, y + 24, `Bin ${line.binCode}`, { size: 8, font: "bold" });
    y += 42;
  }

  if (input.associated.length > 0 && y < LABEL_HEIGHT_PT - 36) {
    page.line(LEFT, y, RIGHT, y);
    y += 12;
    page.text(LEFT, y, "Also pack", { size: 9, font: "bold" });
    y += 12;
    for (const extra of input.associated) {
      if (y > LABEL_HEIGHT_PT - 16) break;
      page.text(LEFT, y, `${extra.quantity}  ${extra.sku}  ${extra.name}`, { size: 8 });
      y += 11;
    }
  }

  return doc.toBytes();
}
