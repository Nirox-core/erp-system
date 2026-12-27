/** Settings -> Tax rates: the default transport item. Client-safe. */
import { z } from "zod";

import type { ServiceTaxMode } from "@/lib/catalog/schemas";

/** `updated_at` of the tax profile: the rates form and this one share it, so each returns the new value. */
const expectedUpdatedAt = z.iso.datetime({ offset: true });

/** null clears the default. */
export const transportSettingsSchema = z.object({ productId: z.guid().nullable(), expectedUpdatedAt });
export const transportServiceCreateSchema = z.object({ expectedUpdatedAt });

export type TransportServiceDTO = {
  id: string;
  sku: string;
  name: string;
  hsnSac: string | null;
  taxCode: string | null;
  sellingPrice: string | null;
  isTransportService: boolean;
  serviceTaxMode: ServiceTaxMode;
};

export type TransportSettingsDTO = {
  /** Null: none chosen, or the chosen one was archived. */
  defaultService: TransportServiceDTO | null;
  /** Every live Service item, transport services first. */
  services: TransportServiceDTO[];
  /** The tax profile works with codes but has none yet. */
  ratesMissing: boolean;
  isGst: boolean;
  updatedAt: string;
};
