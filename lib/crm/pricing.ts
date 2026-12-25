import "server-only";

import { sql } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import type { DbTx } from "@/lib/db";
import { toRpcAddress, type AddressDto } from "@/lib/orders/dto";
import { keepsSavedOverrides, PricingError, type RpcLine } from "@/lib/orders/pricing-core";
import { loadB2bBuyer, loadPricedProducts, priceForDocument, tenantBaseCurrency } from "@/lib/orders/pricing";

import type { MembershipRole } from "@/types";

import type { QuotePreview } from "./dto";
import { evaluateMargin } from "./margin-core";
import { applyDiscounts, baseToDocument, resolveUnitPrice, toBase, type PriceTier, type ResolvedPrice } from "./price-core";
import type { QuoteDraftInput } from "./schemas";

type ListChoice = { id: string | null; ignored: QuotePreview["priceListIgnored"] };

/**
 * Which price list applies: explicit choice, else the B2B account's, else the lead's, else the
 * workspace default for the document currency. A chosen list that cannot be used (inactive, other
 * currency, not in the plan) is reported, never silently swapped for another list.
 */
async function choosePriceList(tx: DbTx, d: QuoteDraftInput, accountId: string | null, currency: string): Promise<ListChoice> {
  const rows = await tx.execute<{
    enabled: boolean;
    chosen: string | null;
    currency: string | null;
    is_active: boolean | null;
    fallback: string | null;
  }>(sql`
    with pick as (
      select coalesce(
        ${d.priceListId}::uuid,
        (select a.price_list_id from public.b2b_accounts a
          where a.id = ${accountId}::uuid and a.deleted_at is null),
        (select l.price_list_id from public.crm_leads l where l.id = ${d.leadId}::uuid and l.deleted_at is null)
      ) as id
    )
    select app.feature_enabled('price_lists') as enabled, pick.id as chosen, p.currency::text as currency, p.is_active,
      (select x.id from public.price_lists x
        where x.tenant_id = app.current_tenant_id() and x.currency = ${currency} and x.is_default and x.is_active) as fallback
    from pick left join public.price_lists p on p.tenant_id = app.current_tenant_id() and p.id = pick.id
  `);
  const r = rows[0];
  if (!r) return { id: null, ignored: null };
  if (r.chosen && r.currency === null) {
    throw Object.assign(new Error("price list not found"), { code: "OM002", detail: "price_list_id" });
  }
  if (!r.enabled) return { id: null, ignored: r.chosen || r.fallback ? "feature_disabled" : null };
  if (!r.chosen) return { id: r.fallback, ignored: null };
  if (!r.is_active) return { id: null, ignored: "inactive" };
  if (r.currency?.trim() !== currency) return { id: null, ignored: "currency" };
  return { id: r.chosen, ignored: null };
}

async function loadTiers(tx: DbTx, listId: string | null, productIds: string[]): Promise<Map<string, PriceTier[]>> {
  const out = new Map<string, PriceTier[]>();
  if (!listId || productIds.length === 0) return out;
  const ids = sql.join(productIds.map((id) => sql`${id}::uuid`), sql`, `);
  const rows = await tx.execute<{ product_id: string; min_qty: string; unit_price: string }>(sql`
    select product_id, min_qty::text as min_qty, unit_price::text as unit_price
    from public.price_list_items
    where tenant_id = app.current_tenant_id() and price_list_id = ${listId}::uuid and product_id in (${ids})
  `);
  for (const r of rows) {
    const tiers = out.get(r.product_id) ?? [];
    tiers.push({ minQty: r.min_qty, unitPrice: r.unit_price });
    out.set(r.product_id, tiers);
  }
  return out;
}

async function loadMrps(tx: DbTx, productIds: string[]): Promise<Map<string, string>> {
  if (productIds.length === 0) return new Map();
  const ids = sql.join(productIds.map((id) => sql`${id}::uuid`), sql`, `);
  const rows = await tx.execute<{ id: string; mrp: string }>(sql`
    select id, mrp::text as mrp from public.products
    where tenant_id = app.current_tenant_id() and id in (${ids}) and mrp is not null
  `);
  return new Map(rows.map((r) => [r.id, r.mrp]));
}

type BuyerDefaults = {
  name: string;
  email: string | null;
  phone: string | null;
  billing_address: unknown;
  shipping_address: unknown;
};

export type PricedQuote = {
  payload: Record<string, unknown> & { lines: RpcLine[] };
  preview: Omit<QuotePreview, "margin">;
  products: ReadonlyMap<string, { sellingPrice: string | null }>;
  pricesIncludeTax: boolean;
};

/** Read-only availability (RLS scoped). Bundles are virtual: floor(min(component available / qty)), 0 without components. */
async function loadAvailable(tx: DbTx, warehouseId: string | null | undefined, ids: string[]): Promise<Map<string, string>> {
  if (!warehouseId || ids.length === 0) return new Map();
  const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  const rows = await tx.execute<{ id: string; available: string | null }>(sql`
    select p.id, (case when p.is_bundle
        then app.bundle_available_qty(p.tenant_id, p.id, array[${warehouseId}::uuid])
      else coalesce((select b.available from public.stock_balances b
        where b.tenant_id = p.tenant_id and b.product_id = p.id and b.warehouse_id = ${warehouseId}::uuid), 0)
      end)::text as available
    from public.products p where p.tenant_id = app.current_tenant_id() and p.id in (${list})
  `);
  return new Map(rows.flatMap((r) => (r.available === null ? [] : [[r.id, r.available] as const])));
}

/** Admin / operations may change a line's tax; a sales rep may only keep what they saved on this quotation. */
async function mayOverrideTax(tx: DbTx, d: QuoteDraftInput, role: MembershipRole): Promise<boolean> {
  if (can(role, "tax.override")) return true;
  const requested = d.lines.flatMap((l) =>
    l.taxCode && l.taxReason ? [{ productId: l.productId, taxCode: l.taxCode, reason: l.taxReason }] : []
  );
  if (requested.length === 0 || !d.quotationId) return false;
  const saved = await tx.execute<{ product_id: string | null; tax_code: string; reason: string }>(sql`
    select product_id, tax_code, reason from public.document_tax_notes
    where quotation_id = ${d.quotationId}::uuid and kind = 'override'
  `);
  return keepsSavedOverrides(
    requested,
    saved.map((r) => ({ productId: r.product_id, taxCode: r.tax_code, reason: r.reason }))
  );
}

/**
 * Prices a quotation draft inside the caller's tenant transaction. Prices, tax and the FX rate are
 * resolved here from RLS-scoped rows; the client only supplies quantities, overrides and discounts.
 * app.rpc_quote_save re-verifies the arithmetic and evaluates the margin.
 */
export async function priceQuotation(tx: DbTx, d: QuoteDraftInput, role: MembershipRole): Promise<PricedQuote> {
  let accountId = d.b2bAccountId;
  if (d.dealId && !accountId) {
    const deal = await tx.execute<{ b2b_account_id: string | null }>(sql`
      select b2b_account_id from public.crm_deals where id = ${d.dealId}::uuid and deleted_at is null
    `);
    accountId = deal[0]?.b2b_account_id ?? null;
  }
  const account = accountId ? await loadB2bBuyer(tx, accountId) : null;
  const defaults = accountId
    ? (
        await tx.execute<BuyerDefaults>(sql`
          select name, email, phone, billing_address, shipping_address from public.b2b_accounts where id = ${accountId}::uuid
        `)
      )[0]
    : undefined;
  const base = await tenantBaseCurrency(tx);
  const currency = d.currency ?? account?.currency ?? base;
  const fx = await tx.execute<{ rate: string }>(sql`select app.fx_rate(app.current_tenant_id(), ${currency}, ${base})::text as rate`);
  const rate = fx[0]?.rate ?? "1";

  const ids = [...new Set(d.lines.flatMap((l) => (l.productId ? [l.productId] : [])))];
  const products = await loadPricedProducts(tx, d.lines);
  const list = await choosePriceList(tx, d, accountId, currency);
  const tiers = await loadTiers(tx, list.id, ids);
  const mrps = await loadMrps(tx, ids);

  const resolved = d.lines.map((line): ResolvedPrice => {
    if (!line.productId) return { unitPrice: line.unitPrice ?? "0", source: "override", listUnitPrice: null };
    const product = products.get(line.productId);
    if (!product) throw new PricingError("product_missing", "product_id");
    const price = resolveUnitPrice({
      quantity: line.quantity,
      override: line.unitPrice,
      tiers: tiers.get(line.productId) ?? [],
      catalogPrice: product.sellingPrice,
      currency,
      rate,
    });
    if (!price) throw new PricingError("price_missing", "unit_price");
    return price;
  });
  const discounts = applyDiscounts(
    d.lines.map((l, i) => ({
      quantity: l.quantity,
      unitPrice: resolved[i].unitPrice,
      discount: l.lineDiscount ?? (l.discount ? { type: "amount", value: l.discount } : undefined),
    })),
    d.discount,
    currency
  );

  const shipCountry = d.shippingAddress.countryCode ?? d.billingAddress.countryCode ?? null;
  const taxId = d.buyer.taxId ?? account?.taxId ?? null;
  const placeOfSupply = d.placeOfSupply ?? account?.placeOfSupply ?? null;
  const priced = await priceForDocument(tx, {
    taxProfileId: d.taxProfileId,
    currency,
    lines: d.lines.map((l, i) => ({ ...l, unitPrice: resolved[i].unitPrice, discount: discounts[i] })),
    placeOfSupply,
    buyerCountry: account?.countryCode ?? shipCountry,
    buyerTaxId: taxId,
    reverseCharge: d.reverseCharge,
    taxExempt: account?.taxExempt ?? false,
    cashRounding: false,
    allowPriceOverride: true, // the margin floor, not the catalog price, is the guardrail for quotes
    allowTaxOverride: await mayOverrideTax(tx, d, role),
  });
  const regime = await tx.execute<{ inclusive: boolean }>(sql`
    select coalesce((config->>'prices_include_tax')::boolean, false) as inclusive
    from public.tax_profiles where id = ${priced.taxProfileId}::uuid
  `);

  const stock = await loadAvailable(tx, d.warehouseId, ids);
  const lines = priced.lines.map((l, i) => {
    const productId = d.lines[i].productId;
    const mrp = productId ? mrps.get(productId) : undefined;
    return {
      ...l,
      mrp: mrp === undefined ? null : baseToDocument(mrp, rate, currency),
      list_unit_price: resolved[i].listUnitPrice,
      price_source: resolved[i].source,
    };
  });
  const address = (a: AddressDto, fallback: unknown) => {
    const own = toRpcAddress(a);
    return Object.keys(own).length > 0 ? own : fallback ?? {};
  };
  return {
    payload: {
      deal_id: d.dealId,
      lead_id: d.leadId,
      contact_id: d.contactId,
      b2b_account_id: accountId,
      price_list_id: list.id,
      warehouse_id: d.warehouseId,
      assigned_user_id: d.assignedUserId,
      currency,
      tax_profile_id: priced.taxProfileId,
      place_of_supply: placeOfSupply,
      reverse_charge: priced.reverseCharge,
      supply_type: priced.supplyType,
      buyer: {
        name: d.buyer.name ?? defaults?.name ?? null,
        phone: d.buyer.phone ?? defaults?.phone ?? null,
        email: d.buyer.email ?? defaults?.email ?? null,
        tax_id: taxId,
      },
      billing_address: address(d.billingAddress, defaults?.billing_address),
      shipping_address: address(d.shippingAddress, defaults?.shipping_address),
      expires_at: d.expiresAt,
      buyer_notes: d.buyerNotes,
      internal_notes: d.internalNotes,
      terms: d.terms,
      show_images: d.showImages,
      show_mrp: d.showMrp,
      reserve_on_accept: d.reserveOnAccept ?? null,
      lines,
      totals: priced.totals,
    },
    preview: {
      currency,
      baseCurrency: base,
      exchangeRate: rate,
      priceListId: list.id,
      priceListIgnored: list.ignored,
      lines: lines.map((l: RpcLine & (typeof lines)[number], i) => ({
        lineNo: i + 1,
        productId: l.product_id,
        quantity: l.quantity,
        mrp: l.mrp,
        listUnitPrice: l.list_unit_price,
        priceSource: l.price_source,
        unitPrice: l.unit_price,
        discount: l.discount,
        taxableValue: l.taxable_value,
        taxCode: l.tax_code,
        taxRate: l.tax_rate,
        taxFallback: l.tax_note?.kind === "fallback",
        taxAmount: l.tax_amount,
        lineTotal: l.line_total,
        available: (l.product_id && stock.get(l.product_id)) || null,
      })),
      subtotal: priced.totals.subtotal,
      discountTotal: priced.totals.discount_total,
      taxTotal: priced.totals.tax_total,
      roundingAdjustment: priced.totals.rounding_adjustment,
      grandTotal: priced.totals.grand_total,
      baseGrandTotal: toBase(priced.totals.grand_total, rate, base),
    },
    products,
    pricesIncludeTax: regime[0]?.inclusive === true,
  };
}

/**
 * Margin of an unsaved draft. app.product_costs / app.quote_min_margin return rows to admins and
 * operations managers only, so for any other role this yields null even if called by mistake.
 */
export async function previewMargin(tx: DbTx, quote: PricedQuote): Promise<QuotePreview["margin"]> {
  const floor = await tx.execute<{ floor: string | null }>(sql`select app.quote_min_margin()::text as floor`);
  const minMarginPct = floor[0]?.floor;
  if (!minMarginPct) return null;
  const ids = [...new Set(quote.preview.lines.flatMap((l) => (l.productId ? [l.productId] : [])))];
  const costs = new Map<string, string | null>();
  if (ids.length) {
    const list = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
    const rows = await tx.execute<{ id: string; cost: string | null }>(sql`
      with parts as (
        select b.bundle_product_id, b.component_product_id, b.quantity from public.product_bundle_items b
        where b.tenant_id = app.current_tenant_id() and b.bundle_product_id in (${list})
      ), costs as materialized (
        select c.product_id, c.cost_price
        from app.product_costs(array(select unnest(array[${list}]) union select component_product_id from parts)) c
      )
      select p.id, coalesce(
          (select c.cost_price from costs c where c.product_id = p.id),
          case when p.is_bundle then (
            select case when count(*) = count(c.cost_price) then sum(c.cost_price * x.quantity) end
            from parts x left join costs c on c.product_id = x.component_product_id where x.bundle_product_id = p.id) end
        )::numeric(14,4)::text as cost
      from public.products p where p.tenant_id = app.current_tenant_id() and p.id in (${list})
    `);
    for (const r of rows) costs.set(r.id, r.cost);
  }
  const result = evaluateMargin({
    rate: quote.preview.exchangeRate,
    minMarginPct,
    pricesIncludeTax: quote.pricesIncludeTax,
    lines: quote.preview.lines.map((l) => ({
      productId: l.productId,
      quantity: l.quantity,
      taxableValue: l.taxableValue,
      taxRate: l.taxRate,
      costPrice: l.productId ? costs.get(l.productId) ?? null : null,
      catalogPrice: l.productId ? quote.products.get(l.productId)?.sellingPrice ?? null : null,
    })),
  });
  return { ...result, minMarginPct };
}
