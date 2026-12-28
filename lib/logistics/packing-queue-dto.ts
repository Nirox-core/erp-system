import type { CropBox, LabelPreset } from "./label-crop";
import type { LabelStatus } from "./label-status";

export const PACKING_QUEUE_PAGE_SIZE = 50;

/** Cost-blind packing queue row. No price, tax or cost field. */
export type PackingQueueItem = {
  orderId: string;
  orderNumber: string;
  channel: string;
  storeName: string;
  dispatchBy: string | null;
  labelStatus: LabelStatus;
  labelPreset: LabelPreset | null;
  cropBox: CropBox | null;
  printCount: number;
  printedAt: string | null;
  items: { sku: string; name: string; quantity: string; binCode: string | null; thumbnailUrl: string | null }[];
  associated: { sku: string; name: string; quantity: string }[];
};

export type PackingQueuePage = {
  items: PackingQueueItem[];
  total: number;
  page: number;
  pageSize: number;
  q: string;
};

/** Trim and cap the packing search. Wildcards in the typed text stay literal. */
export function packingQueueSearch(raw: string | undefined): { q: string; like: string | null } {
  const q = (raw ?? "").trim().slice(0, 80);
  if (!q) return { q: "", like: null };
  return { q, like: `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` };
}
