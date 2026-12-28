/**
 * Locked 4 × 6 in (288 × 432 pt) shipping-label crop. Crop only: never stamps SKU, quantity or any extra text.
 * Crop boxes are PDF user-space ratios, origin bottom-left, 0..1. Pure: no I/O, no tenant data.
 */
import { PDFDocument } from "pdf-lib";

export const LABEL_WIDTH_PT = 288;
export const LABEL_HEIGHT_PT = 432;
export const LABEL_MAX_BYTES = 4 * 1024 * 1024;
export const LABEL_MAX_PAGES = 8;
export const LABEL_PRESETS = ["flipkart", "meesho", "amazon", "custom"] as const;
export type LabelPreset = (typeof LABEL_PRESETS)[number];

export type CropBox = {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export const LABEL_ERROR_CODES = [
  "empty",
  "not_pdf",
  "too_large",
  "encrypted",
  "corrupted",
  "too_many_pages",
  "page_too_large",
  "crop_out_of_bounds",
] as const;
export type LabelErrorCode = (typeof LABEL_ERROR_CODES)[number];

export class LabelCropError extends Error {
  readonly code: LabelErrorCode;
  constructor(code: LabelErrorCode, message: string) {
    super(message);
    this.name = "LabelCropError";
    this.code = code;
  }
}

/**
 * Measured from the owner's A4 samples (595 × 842 pt, unencrypted, rotate 0). Ratios only; no customer text.
 * meesho: top section including Product Details, stop above TAX INVOICE (~y 487/842).
 * flipkart: top E-Kart block, stop at the barcode rule (~y 475/842).
 * amazon 1-page: left of the TAX INVOICE split (x 310/595). amazon 2-page: whole first page.
 */
export const PRESET_CROP_BOXES = {
  meesho: { pageIndex: 0, x: 0, y: 0.578, width: 1, height: 0.422 },
  flipkart: { pageIndex: 0, x: 0, y: 0.56, width: 1, height: 0.44 },
  amazon: { pageIndex: 0, x: 0, y: 0, width: 0.521, height: 1 },
  custom: { pageIndex: 0, x: 0, y: 0, width: 1, height: 1 },
} as const satisfies Record<LabelPreset, CropBox>;

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];

export function looksLikePdf(bytes: Uint8Array): boolean {
  return bytes.length > 8 && PDF_MAGIC.every((b, i) => bytes[i] === b);
}

export function isLabelPreset(value: unknown): value is LabelPreset {
  return typeof value === "string" && (LABEL_PRESETS as readonly string[]).includes(value);
}

export function validateCropBox(box: CropBox, pageCount = LABEL_MAX_PAGES): CropBox {
  const { pageIndex, x, y, width, height } = box;
  if (
    !Number.isInteger(pageIndex) ||
    pageIndex < 0 ||
    pageIndex >= pageCount ||
    ![x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n)) ||
    x < 0 ||
    y < 0 ||
    x >= 1 ||
    y >= 1 ||
    width <= 0.05 ||
    height <= 0.05 ||
    x + width > 1 + 1e-9 ||
    y + height > 1 + 1e-9
  ) {
    throw new LabelCropError("crop_out_of_bounds", "Crop box is outside the page");
  }
  return { pageIndex, x, y, width, height };
}

function sameCropBox(a: CropBox, b: CropBox): boolean {
  return (
    a.pageIndex === b.pageIndex &&
    Math.abs(a.x - b.x) < 1e-6 &&
    Math.abs(a.y - b.y) < 1e-6 &&
    Math.abs(a.width - b.width) < 1e-6 &&
    Math.abs(a.height - b.height) < 1e-6
  );
}

export function presetCropBox(preset: LabelPreset, pageCount: number, override?: CropBox | null): CropBox {
  // A named preset's default box is not a user override: Amazon two-page labels still take the whole first page.
  if (override && (preset === "custom" || !sameCropBox(override, PRESET_CROP_BOXES[preset]))) {
    return validateCropBox(override, pageCount);
  }
  if (preset === "amazon" && pageCount >= 2) return validateCropBox({ pageIndex: 0, x: 0, y: 0, width: 1, height: 1 }, pageCount);
  return validateCropBox(PRESET_CROP_BOXES[preset], pageCount);
}

function encryptionHint(err: unknown): boolean {
  const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /encrypt/i.test(text);
}

function hasEncryptDict(bytes: Uint8Array): boolean {
  const text = new TextDecoder("latin1").decode(bytes);
  return /\/Encrypt\b/.test(text);
}

export async function inspectLabelPdf(bytes: Uint8Array): Promise<{ pageCount: number; pages: { width: number; height: number; rotation: number }[] }> {
  if (bytes.length === 0) throw new LabelCropError("empty", "PDF is empty");
  if (bytes.length > LABEL_MAX_BYTES) throw new LabelCropError("too_large", "PDF is larger than 4 MB");
  if (!looksLikePdf(bytes)) throw new LabelCropError("not_pdf", "File is not a PDF");
  if (hasEncryptDict(bytes)) throw new LabelCropError("encrypted", "PDF is password-locked");
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
  } catch (err) {
    if (encryptionHint(err)) throw new LabelCropError("encrypted", "PDF is password-locked");
    throw new LabelCropError("corrupted", "PDF could not be read");
  }
  try {
    const pageCount = doc.getPageCount();
    if (pageCount < 1) throw new LabelCropError("corrupted", "PDF has no pages");
    if (pageCount > LABEL_MAX_PAGES) throw new LabelCropError("too_many_pages", "PDF has too many pages");
    const pages = doc.getPages().map((page) => {
      const { width, height } = page.getSize();
      if (width < 50 || height < 50 || width > 2000 || height > 2000) {
        throw new LabelCropError("page_too_large", "PDF page size is not usable");
      }
      return { width, height, rotation: page.getRotation().angle };
    });
    return { pageCount, pages };
  } catch (err) {
    if (err instanceof LabelCropError) throw err;
    if (encryptionHint(err) || hasEncryptDict(bytes)) throw new LabelCropError("encrypted", "PDF is password-locked");
    throw new LabelCropError("corrupted", "PDF could not be read");
  }
}

/**
 * Crops one region and writes a new 288 × 432 pt page, scaled uniformly and centred.
 * The source bytes are not modified. No text is drawn on the output.
 */
export async function cropLabelPdf(
  bytes: Uint8Array,
  preset: LabelPreset,
  cropBox?: CropBox | null
): Promise<{ pdf: Uint8Array; cropBox: CropBox; pageCount: number }> {
  const inspected = await inspectLabelPdf(bytes);
  const box = presetCropBox(preset, inspected.pageCount, cropBox);
  let src: PDFDocument;
  try {
    src = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false });
  } catch (err) {
    if (encryptionHint(err) || hasEncryptDict(bytes)) throw new LabelCropError("encrypted", "PDF is password-locked");
    throw new LabelCropError("corrupted", "PDF could not be read");
  }
  const page = src.getPage(box.pageIndex);
  const { width, height } = page.getSize();
  const left = box.x * width;
  const bottom = box.y * height;
  const right = (box.x + box.width) * width;
  const top = (box.y + box.height) * height;
  const out = await PDFDocument.create();
  const embedded = await out.embedPage(page, { left, bottom, right, top });
  const scale = Math.min(LABEL_WIDTH_PT / embedded.width, LABEL_HEIGHT_PT / embedded.height);
  const drawW = embedded.width * scale;
  const drawH = embedded.height * scale;
  const target = out.addPage([LABEL_WIDTH_PT, LABEL_HEIGHT_PT]);
  target.drawPage(embedded, {
    x: (LABEL_WIDTH_PT - drawW) / 2,
    y: (LABEL_HEIGHT_PT - drawH) / 2,
    width: drawW,
    height: drawH,
  });
  const pdf = await out.save({ useObjectStreams: false });
  return { pdf, cropBox: box, pageCount: inspected.pageCount };
}

export async function mergePdfPages(parts: readonly Uint8Array[]): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  for (const part of parts) {
    const src = await PDFDocument.load(part, { ignoreEncryption: false, updateMetadata: false });
    const copied = await out.copyPages(src, src.getPageIndices());
    for (const page of copied) out.addPage(page);
  }
  return out.save({ useObjectStreams: false });
}
