import "server-only";

import { sql, type SQL } from "drizzle-orm";

import type { ServiceTaxMode } from "@/lib/catalog/schemas";
import type { DbTx } from "@/lib/db";

import type { TransportServiceDTO } from "./transport-schemas";

type Row = {
  id: string;
  sku: string;
  name: string;
  hsn_sac: string | null;
  tax_code: string | null;
  selling_price: string | null;
  is_transport_service: boolean;
  service_tax_mode: ServiceTaxMode;
};

async function readServices(tx: DbTx, where: SQL): Promise<TransportServiceDTO[]> {
  const rows = await tx.execute<Row>(sql`
    select p.id, p.sku, p.name, p.hsn_sac, p.tax_code, p.selling_price::text as selling_price, p.is_transport_service, p.service_tax_mode
    from public.products p
    where p.tenant_id = app.current_tenant_id() and p.deleted_at is null and p.item_kind = 'service' and ${where}
    order by p.is_transport_service desc, lower(p.name), p.id limit 200
  `);
  return rows.map((r) => ({
    id: r.id,
    sku: r.sku,
    name: r.name,
    hsnSac: r.hsn_sac,
    taxCode: r.tax_code,
    sellingPrice: r.selling_price,
    isTransportService: r.is_transport_service,
    serviceTaxMode: r.service_tax_mode,
  }));
}

export const listServices = (tx: DbTx): Promise<TransportServiceDTO[]> => readServices(tx, sql`true`);

/** tax_profiles.config.defaultTransportProductId, when that item is still a live service of this workspace. */
export async function loadDefaultTransport(tx: DbTx): Promise<TransportServiceDTO | null> {
  // Compared as text: the config is jsonb, so its shape is not trusted.
  const rows = await readServices(
    tx,
    sql`p.id::text = (select tp.config->>'defaultTransportProductId' from public.tax_profiles tp
        where tp.tenant_id = app.current_tenant_id() and tp.is_default order by tp.created_at limit 1)`
  );
  return rows[0] ?? null;
}
