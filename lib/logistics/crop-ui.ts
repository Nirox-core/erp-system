/**
 * Browser crop controls use a top-left origin. Step 3A `cropBox` uses PDF user space
 * (origin bottom-left, ratios 0..1). Pure conversion: no I/O.
 */
import type { CropBox, LabelPreset } from "./label-crop";

/** Same boxes as Step 3A `PRESET_CROP_BOXES`. Kept here so this module stays free of pdf-lib. */
const NAMED_PRESET_BOXES = {
  meesho: { pageIndex: 0, x: 0, y: 0.578, width: 1, height: 0.422 },
  flipkart: { pageIndex: 0, x: 0, y: 0.56, width: 1, height: 0.44 },
  amazon: { pageIndex: 0, x: 0, y: 0, width: 0.521, height: 1 },
} as const satisfies Record<Exclude<LabelPreset, "custom">, CropBox>;

export const LABEL_MAX_BYTES = 4 * 1024 * 1024;
export const BULK_PRINT_MAX = 50;

export type UiCropEdges = {
  top: number;
  bottom: number;
  left: number;
  right: number;
};

const MIN_SIZE = 0.0500001;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** PDF box -> UI edges. `top` is distance from the top of the page. */
export function pdfCropToUi(box: CropBox): UiCropEdges {
  const top = round6(1 - box.y - box.height);
  const bottom = round6(box.y);
  const left = round6(box.x);
  const right = round6(1 - box.x - box.width);
  return { top, bottom, left, right };
}

/**
 * UI edges -> PDF box. `pdfY = 1 - uiTop - height`.
 * Edges that would invert or shrink below the Step 3A minimum are clamped.
 */
export function uiCropToPdf(pageIndex: number, edges: UiCropEdges): CropBox {
  let left = clamp01(edges.left);
  let right = clamp01(edges.right);
  let top = clamp01(edges.top);
  let bottom = clamp01(edges.bottom);
  if (left + right > 1 - MIN_SIZE) {
    const extra = left + right - (1 - MIN_SIZE);
    left = Math.max(0, left - extra / 2);
    right = Math.max(0, 1 - MIN_SIZE - left);
  }
  if (top + bottom > 1 - MIN_SIZE) {
    const extra = top + bottom - (1 - MIN_SIZE);
    top = Math.max(0, top - extra / 2);
    bottom = Math.max(0, 1 - MIN_SIZE - top);
  }
  const width = round6(Math.max(MIN_SIZE, 1 - left - right));
  const height = round6(Math.max(MIN_SIZE, 1 - top - bottom));
  const x = round6(Math.min(left, 1 - width));
  const y = round6(Math.min(Math.max(0, 1 - top - height), 1 - height));
  return { pageIndex: Number.isInteger(pageIndex) && pageIndex >= 0 ? pageIndex : 0, x, y, width, height };
}

function sameBox(a: CropBox, b: CropBox): boolean {
  return (
    a.pageIndex === b.pageIndex &&
    Math.abs(a.x - b.x) < 1e-6 &&
    Math.abs(a.y - b.y) < 1e-6 &&
    Math.abs(a.width - b.width) < 1e-6 &&
    Math.abs(a.height - b.height) < 1e-6
  );
}

/** Named presets omit the default box so the server can apply Amazon's two-page rule. */
export function cropBoxForSubmit(preset: LabelPreset, cropBox: CropBox): CropBox | undefined {
  if (preset === "custom") return cropBox;
  return sameBox(cropBox, NAMED_PRESET_BOXES[preset]) ? undefined : cropBox;
}

export function defaultPresetForChannel(channel: string): LabelPreset {
  if (channel === "flipkart" || channel === "meesho" || channel === "amazon") return channel;
  return "custom";
}

export function storeKeyForUi(input: { channel: string; channelConnectionId?: string | null; manualStoreId?: string | null }): string {
  if (input.channelConnectionId) return input.channelConnectionId;
  if (input.manualStoreId) return `store:${input.manualStoreId}`;
  return input.channel || "manual";
}

/** `X-Skipped-Orders` is a comma-separated list of order UUIDs. Unknown tokens are dropped. */
export function parseSkippedOrdersHeader(value: string | null | undefined): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of value.split(",")) {
    const id = part.trim();
    if (!UUID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function clientLabelFileError(file: File | null): "empty" | "not_pdf" | "too_large" | null {
  if (!file || file.size === 0) return "empty";
  if (file.size > LABEL_MAX_BYTES) return "too_large";
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  if (type && type !== "application/pdf") return "not_pdf";
  if (!name.endsWith(".pdf") && type !== "application/pdf") return "not_pdf";
  return null;
}
