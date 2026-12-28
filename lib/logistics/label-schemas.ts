import { z } from "zod";

import { LABEL_PRESETS } from "./label-crop";

export const cropBoxSchema = z
  .object({
    pageIndex: z.number().int().min(0).max(7),
    x: z.number().gte(0).lt(1),
    y: z.number().gte(0).lt(1),
    width: z.number().gt(0.05).lte(1),
    height: z.number().gt(0.05).lte(1),
  })
  .refine((b) => b.x + b.width <= 1 && b.y + b.height <= 1, { message: "crop_out_of_bounds" });

export const labelPresetSchema = z.enum(LABEL_PRESETS);

export const recropLabelSchema = z.object({
  orderId: z.guid(),
  preset: labelPresetSchema,
  cropBox: cropBoxSchema.optional(),
  rememberStore: z.boolean().optional(),
});

export const bulkPrintSchema = z.object({
  orderIds: z.array(z.guid()).min(1).max(50),
  mode: z.enum(["labels_only", "labels_and_sheets"]),
});

export const labelDownloadKindSchema = z.enum(["cropped", "original", "item-sheet"]);
