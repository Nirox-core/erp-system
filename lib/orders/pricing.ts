import "server-only";

import { sql } from "drizzle-orm";

import type { DbTx } from "@/lib/db";
import type { DocumentLineInput } from "@/lib/orders/schemas";
import { TAX_REGIMES, type TaxProfile, type TaxProfileConfig, type TaxRegime } from "@/lib/tax/engine";

import { priceDocument, PricingError, type PricedDocument, type PricedProduct } from "./pricing-core";

/**
 * Server-side pricing inside the caller's tenant transaction (RLS-scoped reads only). Products,
 * the tax profile, B2B buyer data and the currency are always loaded here, never taken from the
 * client. The RPC re-validates the arithmetic, list prices (sales_rep) and product ownership.
 */
export class TaxConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaxConfigError";
  }
}

type ProfileRow = { id: string; tax_regime: string; country_code: string | null; config: TaxProfileConfig | null };

export async function loadTaxProfile(tx: DbTx, profileId: string | null): Promise<{ id: string; profile: TaxProfile }> {
  const rows = await tx.execute<ProfileRow>(sql`
    select tp.id, tp.tax_regime, coalesce(tp.country_code, t.country_code)::text as country_code, tp.config
    from public.tax_profiles tp
    join public.tenants t on t.id = tp.tenant_id
    where tp.tenant_id = app.current_tenant_id()
      and (tp.id = ${profileId}::uuid or (${profileId}::uuid is null and tp.is_default))
    order by tp.is_default desc, tp.created_at
    limit 1
  `);
  const row = rows[0];
  if (!row) throw Object.assign(new Error("tax profile not found"), { code: "OM002", detail: "tax_profile_id" });
  if (!(TAX_REGIMES as readonly string[]).includes(row.tax_regime)) {
    throw new TaxConfigError(`unsupported tax regime ${row.tax_regime}`);
  }
  const config = row.config ?? {};
  return {
    id: row.id,
    profile: {
      regime: row.tax_regime as TaxRegime,
      pricesIncludeTax: config.prices_include_tax === true,
      sellerCountry: (row.country_code ?? "IN").trim().toUpperCase(),
      config,
    },
  };
}

type ProductRow = {
  id: string;
  sku: string;
  name: string;
  hsn_sac: string | null;
  uom: string;
  selling_price: string | null;
  tax_code: string | null;
};

export async function loadPricedProducts(tx: DbTx, lines: readonly DocumentLineInput[]): Promise<Map<string, PricedProduct>> {
  const ids = [...new Set(lines.map((l) => l.productId).filter((id): id is string => !!id))];
  const map = new Map<string, PricedProduct>();
  if (ids.length === 0) return map;
  const list = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `
  );
  // Explicit columns: app_runtime has no SELECT on products.cost_price.
  const rows = await tx.execute<ProductRow>(sql`
    select p.id, p.sku, p.name, p.hsn_sac, p.uom, p.selling_price::text as selling_price, p.tax_code
    from public.products p
    where p.tenant_id = app.current_tenant_id() and p.deleted_at is null and p.id in (${list})
  `);
  for (const r of rows) {
    map.set(r.id, {
      id: r.id,
      sku: r.sku,
      name: r.name,
      hsnSac: r.hsn_sac,
      uom: r.uom,
      sellingPrice: r.selling_price,
      taxCode: r.tax_code,
    });
  }
  return map;
}

export type BuyerContext = {
  countryCode: string | null;
  placeOfSupply: string | null;
  taxId: string | null;
  taxExempt: boolean;
  currency: string | null;
};

export async function loadB2bBuyer(tx: DbTx, accountId: string): Promise<BuyerContext> {
  const rows = await tx.execute<{
    country_code: string | null;
    place_of_supply: string | null;
    tax_id: string | null;
    tax_exempt: boolean;
    currency: string | null;
  }>(sql`
    select country_code::text as country_code, place_of_supply, tax_id, tax_exempt, currency::text as currency
    from public.b2b_accounts
    where tenant_id = app.current_tenant_id() and id = ${accountId}::uuid and deleted_at is null
  `);
  const r = rows[0];
  if (!r) throw Object.assign(new Error("b2b account not found"), { code: "OM002", detail: "b2b_account_id" });
  return {
    countryCode: r.country_code?.trim() ?? null,
    placeOfSupply: r.place_of_supply,
    taxId: r.tax_id,
    taxExempt: r.tax_exempt,
    currency: r.currency?.trim() ?? null,
  };
}

export async function tenantBaseCurrency(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ currency: string }>(
    sql`select coalesce(base_currency, 'INR')::text as currency from public.tenants where id = app.current_tenant_id()`
  );
  return (rows[0]?.currency ?? "INR").trim();
}

export async function priceForDocument(
  tx: DbTx,
  input: {
    taxProfileId: string | null;
    currency: string;
    lines: readonly DocumentLineInput[];
    placeOfSupply: string | null;
    buyerCountry: string | null;
    buyerTaxId: string | null;
    reverseCharge: boolean;
    taxExempt: boolean;
    cashRounding: boolean;
    allowPriceOverride: boolean;
  }
): Promise<PricedDocument & { taxProfileId: string }> {
  // Sequential: one connection per transaction.
  const { id, profile } = await loadTaxProfile(tx, input.taxProfileId);
  const products = await loadPricedProducts(tx, input.lines);
  // Catalog prices are in the tenant base currency: a foreign-currency line needs an explicit price.
  if (
    input.lines.some((l) => l.productId && (l.unitPrice === undefined || !input.allowPriceOverride)) &&
    input.currency !== (await tenantBaseCurrency(tx))
  ) {
    throw new PricingError("price_missing", "unit_price_currency");
  }
  const priced = priceDocument({
    profile,
    context: {
      currency: input.currency,
      placeOfSupply: input.placeOfSupply,
      buyerCountry: input.buyerCountry,
      buyerTaxId: input.buyerTaxId,
      reverseCharge: input.reverseCharge,
      cashRounding: input.cashRounding,
    },
    products,
    lines: input.lines.map((l) => ({
      productId: l.productId,
      description: l.description,
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discount: l.discount,
      hsnSac: l.hsnSac,
      uom: l.uom,
      taxCode: l.taxCode,
    })),
    allowPriceOverride: input.allowPriceOverride,
    // Tax-exempt B2B buyers: zero-rated lines (exemption certificate is on the account).
    resolver: input.taxExempt ? () => [] : undefined,
  });
  return { ...priced, taxProfileId: id };
}
