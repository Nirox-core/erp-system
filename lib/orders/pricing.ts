import "server-only";

import { sql } from "drizzle-orm";

import type { DbTx } from "@/lib/db";
import type { DocumentLineInput } from "@/lib/orders/schemas";
import { isCurrencyExact, parseUnits } from "@/lib/money/decimal";
import {
  computeDocumentTax,
  knownTaxCode,
  regimeUsesTaxCodes,
  TAX_REGIMES,
  type SupplyType,
  type TaxLineInput,
  type TaxLineResult,
  type TaxProfile,
  type TaxProfileConfig,
  type TaxRegime,
  type TaxResult,
} from "@/lib/tax/engine";

import { highestGoodsTax, isServiceLine, priceDocument, PricingError, type PricedDocument, type PricedProduct, type RpcTaxNote } from "./pricing-core";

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
  item_kind: string;
  is_transport_service: boolean;
  service_tax_mode: string;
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
    select p.id, p.sku, p.name, p.hsn_sac, p.uom, p.selling_price::text as selling_price, p.tax_code,
      p.item_kind, p.is_transport_service, p.service_tax_mode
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
      itemKind: r.item_kind,
      isTransportService: r.is_transport_service,
      serviceTaxMode: r.service_tax_mode,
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
    allowTaxOverride: boolean;
  }
): Promise<PricedDocument & { taxProfileId: string }> {
  // Sequential: one connection per transaction.
  const { id, profile } = await loadTaxProfile(tx, input.taxProfileId);
  const products = await loadPricedProducts(tx, input.lines);
  // Catalog prices are in the tenant base currency: a foreign-currency line needs an explicit price.
  const typed = (l: DocumentLineInput) =>
    l.unitPrice !== undefined && (input.allowPriceOverride || products.get(l.productId ?? "")?.itemKind === "service");
  if (
    input.lines.some((l) => l.productId && !typed(l)) &&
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
      taxReason: l.taxReason,
    })),
    allowPriceOverride: input.allowPriceOverride,
    allowTaxOverride: input.allowTaxOverride,
    // Tax-exempt B2B buyers: zero-rated lines (exemption certificate is on the account).
    resolver: input.taxExempt ? () => [] : undefined,
  });
  return { ...priced, taxProfileId: id };
}

type StoredOrderRow = {
  tax_profile_id: string | null;
  tax_regime: string | null;
  prices_include_tax: boolean;
  currency: string;
  place_of_supply: string | null;
  supply_type: SupplyType | null;
  reverse_charge: boolean;
  untaxed_exempt: boolean;
  buyer_country: string | null;
  taxed_as: SupplyType | null;
};

type StoredOrder = { profile: TaxProfile; sameRegime: boolean; currency: string; price: (line: TaxLineInput) => TaxResult };

/** A saved order's own currency, supply type and tax-inclusive pricing: only the rate table is today's. */
async function loadStoredOrder(tx: DbTx, orderId: string): Promise<StoredOrder> {
  const rows = await tx.execute<StoredOrderRow>(sql`
    select o.tax_profile_id, o.tax_regime, o.prices_include_tax, o.currency::text as currency, o.place_of_supply, o.supply_type,
      coalesce((o.metadata->>'reverse_charge')::boolean, false) as reverse_charge,
      o.tax_total = 0 and coalesce(a.tax_exempt, false) as untaxed_exempt,
      coalesce(a.country_code::text, nullif(o.shipping_address->>'country_code', ''), nullif(o.billing_address->>'country_code', '')) as buyer_country,
      -- Orders from before supply_type was stored: the split already on the lines decides.
      (select case when bool_or(x.tax_components @> '[{"code": "IGST"}]') then 'inter_state'
                   when bool_or(x.tax_components @> '[{"code": "CGST"}]') then 'intra_state' end
        from public.order_items x where x.order_id = o.id) as taxed_as
    from public.orders o
    left join public.b2b_accounts a on a.tenant_id = o.tenant_id and a.id = o.b2b_account_id
    where o.id = ${orderId}::uuid and o.deleted_at is null
  `);
  const o = rows[0];
  if (!o) throw Object.assign(new Error("order not found"), { code: "OM002", detail: "order_id" });
  const { profile } = await loadTaxProfile(tx, o.tax_profile_id);
  const currency = o.currency.trim();
  const context = {
    currency,
    placeOfSupply: o.place_of_supply,
    buyerCountry: o.buyer_country?.trim() ?? null,
    reverseCharge: o.reverse_charge,
    supplyType: o.supply_type ?? (o.tax_regime === "IN_GST" ? o.taxed_as : null),
  };
  return {
    profile,
    sameRegime: profile.regime === o.tax_regime,
    currency,
    price: (line) =>
      computeDocumentTax({ ...profile, pricesIncludeTax: o.prices_include_tax }, context, [line], o.untaxed_exempt ? () => [] : undefined),
  };
}

export type RepricedLine = TaxLineResult & { line_no: number; tax_code: string; supply_type: SupplyType };

/**
 * One stored order line with another tax code. Quantity, price and discount are the order's own.
 * app.rpc_order_tax_override re-checks all of it.
 */
export async function repriceOrderLine(tx: DbTx, orderId: string, lineNo: number, taxCode: string): Promise<RepricedLine> {
  const order = await loadStoredOrder(tx, orderId);
  const items = await tx.execute<{ quantity: string; unit_price: string; discount: string }>(sql`
    select quantity::text as quantity, unit_price::text as unit_price, discount::text as discount
    from public.order_items where order_id = ${orderId}::uuid and line_no = ${lineNo}
  `);
  const item = items[0];
  if (!item) throw Object.assign(new Error("order line not found"), { code: "OM002", detail: "line_no" });
  const code = order.sameRegime ? knownTaxCode(order.profile, taxCode) : null;
  if (code === null) throw new PricingError("tax_code_unknown", "tax_code");
  const result = order.price({ quantity: item.quantity, unitPrice: item.unit_price, discount: item.discount, taxCode: code });
  return { ...result.lines[0]!, line_no: lineNo, tax_code: code, supply_type: result.supplyType };
}

/** `keep`: the saved rate; `auto`: as a new line would be taxed (the goods' saved rate for a service taxed like them). */
export type ServiceLineTax = { mode: "keep" } | { mode: "auto" } | { mode: "override"; code: string };
export type PricedServiceLine = TaxLineResult & { tax_code: string | null; tax_note: RpcTaxNote | null; supply_type: SupplyType };

/** Prices one service line for a saved order. app.rpc_order_transport_set checks rate, amounts and item again. */
export async function priceServiceLine(
  tx: DbTx,
  orderId: string,
  input: { lineNo: number | null; productId: string; amount: string; tax: ServiceLineTax }
): Promise<PricedServiceLine> {
  const order = await loadStoredOrder(tx, orderId);
  const { profile } = order;
  if (!order.sameRegime) throw new PricingError("tax_code_unknown", "tax_code");
  if (!isCurrencyExact(parseUnits(input.amount), order.currency)) throw new PricingError("price_missing", "unit_price_precision");
  const saved = await tx.execute<{ line_no: number; tax_code: string | null; tax_rate: string; item_kind: string | null; hsn_sac: string | null }>(sql`
    select i.line_no, i.tax_code, i.tax_rate::text as tax_rate, p.item_kind, i.hsn_sac
    from public.order_items i left join public.products p on p.tenant_id = i.tenant_id and p.id = i.product_id
    where i.order_id = ${orderId}::uuid order by i.line_no
  `);
  let code: string | null;
  let rate: string | undefined;
  if (input.tax.mode === "keep") {
    const line = saved.find((l) => l.line_no === input.lineNo);
    if (!line) throw Object.assign(new Error("order line not found"), { code: "OM002", detail: "line_no" });
    code = line.tax_code;
    rate = line.tax_rate;
  } else if (input.tax.mode === "override") {
    code = knownTaxCode(profile, input.tax.code);
    if (code === null) throw new PricingError("tax_code_unknown", "tax_code");
  } else {
    const products = await tx.execute<{ tax_code: string | null; service_tax_mode: string }>(sql`
      select tax_code, service_tax_mode from public.products where id = ${input.productId}::uuid
    `);
    const product = products[0];
    if (!product) throw new PricingError("product_missing", "product_id");
    const goods =
      product.service_tax_mode === "same_as_goods" && regimeUsesTaxCodes(profile.regime)
        ? highestGoodsTax(saved.map((l) => ({ service: isServiceLine(l.item_kind, l.hsn_sac), rate: l.tax_rate, code: l.tax_code })))
        : null;
    const own = goods ? goods.code : product.tax_code;
    code = own && (knownTaxCode(profile, own) ?? own);
    rate = goods?.rate;
  }
  // Region and group regimes have one rate per order; a stored rate only stands in for a code.
  const result = order.price({ quantity: "1", unitPrice: input.amount, discount: "0", taxCode: code, rate });
  return {
    ...result.lines[0]!,
    tax_code: code,
    tax_note: result.unknownTaxCodes.length > 0 ? { kind: "fallback" } : null,
    supply_type: result.supplyType,
  };
}
