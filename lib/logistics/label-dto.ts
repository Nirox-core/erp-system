import type { CropBox, LabelPreset } from "./label-crop";
import type { LabelStatus } from "./label-status";

/** Client-safe label metadata. Storage paths never appear here. */
export type OrderLabelView = {
  status: LabelStatus;
  preset: LabelPreset | null;
  cropBox: CropBox | null;
  printCount: number;
  printedAt: string | null;
};

export type StoreCropPrefView = {
  storeKey: string;
  preset: LabelPreset;
  cropBox: CropBox;
};
