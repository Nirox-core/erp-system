import "server-only";

import { sql } from "drizzle-orm";

import type { DbTx } from "@/lib/db";
import { formatUnits, isCurrencyExact, MoneyError, parseUnits, sumUnits } from "@/lib/money/decimal";
import { TaxEngineError } from "@/lib/tax/engine";
import { loadDefaultTransport } from "@/lib/tax/transport";

import {
  evaluateOrderImport,
  importPlaceOfSupply,
  resolveLinePrice,
  type ImportProduct,
  type ImportStock,
  type OrderImportIssue,
  type OrderImportParse,
} from "./csv-import";
import { toRpcAddress } from "./dto";
import type { OrderImportResult } from "./import-dto";
import { loadPricedProducts, loadTaxProfile, tenantBaseCurrency } from "./pricing";
import { priceDocument, PricingError, type PricingLineInput } from "./pricing-core";

export type OrderImportOptions = { warehouseId: string; manualStoreId: string | null; confirm: boolean };
export type OrderImportAnalysis = {
  result: Omit<OrderImportResult, "status" | "batchId" | "created" | "oversoldStores">;
  /** Orders for app.rpc_order_import_commit; only complete when there are no errors. */
  payload: Record<string, unknown>[];
};

const notFound = (detail: string) => Object.assign(new Error(`${detail} not found`), { code: "OM002", detail });

async function assertTarget(tx: DbTx, o: OrderImportOptions): Promise<void> {
  const [w] = await tx.execute<{ id: string }>(sql`select id from public.warehouses where tenant_id = app.current_tenant_id() and id = ${o.warehouseId}::uuid`);
  if (!w) throw notFound("warehouse_id");
  if (!o.manualStoreId) return;
  const [s] = await tx.execute<{ archived: boolean }>(
    sql`select deleted_at is not null as archived from public.manual_stores where tenant_id = app.current_tenant_id() and id = ${o.manualStoreId}::uuid`
  );
  if (!s) throw notFound("manual_store_id");
  if (s.archived) throw Object.assign(new Error("store is archived"), { code: "OM043", detail: "store_archived" });
}

async function loadProducts(tx: DbTx, skus: readonly string[]): Promise<ImportProduct[]> {
  const rows = await tx.execute<{
    id: string; sku: string; deleted: boolean; is_bundle: boolean; is_associated: boolean; track_inventory: boolean; components: { product_id: string; quantity: string }[] | null;
  }>(sql`
    select p.id, p.sku, p.deleted_at is not null as deleted, p.is_bundle, p.item_kind = 'associated' as is_associated, p.track_inventory,
           (select jsonb_agg(jsonb_build_object('product_id', b.component_product_id, 'quantity', b.quantity::text))
            from public.product_bundle_items b join public.products c on c.tenant_id = b.tenant_id and c.id = b.component_product_id and c.track_inventory and c.item_kind = 'goods'
            where p.is_bundle and b.tenant_id = p.tenant_id and b.bundle_product_id = p.id) as components
    from public.products p
    where p.tenant_id = app.current_tenant_id() and lower(p.sku) in (select lower(x) from jsonb_array_elements_text(${JSON.stringify(skus)}::jsonb) x)`);
  return rows.map((r) => ({
    id: r.id,
    sku: r.sku,
    deleted: r.deleted,
    isBundle: r.is_bundle,
    isAssociated: r.is_associated,
    trackInventory: r.track_inventory,
    components: (r.components ?? []).map((c) => ({ productId: c.product_id, quantity: c.quantity })),
  }));
}

async function loadStock(tx: DbTx, warehouseId: string, productIds: readonly string[]): Promise<Map<string, ImportStock>> {
  const rows = await tx.execute<{ id: string; sellable: string; expired: string }>(sql`
    select x.id, app.stock_sellable(app.current_tenant_id(), ${warehouseId}::uuid, x.id)::text as sellable,
           app.stock_expired_qty(app.current_tenant_id(), ${warehouseId}::uuid, x.id)::text as expired
    from (select distinct v::uuid as id from jsonb_array_elements_text(${JSON.stringify(productIds)}::jsonb) v) x`);
  return new Map(rows.map((r) => [r.id, { sellable: r.sellable, expired: r.expired }]));
}

/** Lower-case order number -> the order that holds it, in the store and (for marketplace files) in the channel. */
async function loadExisting(tx: DbTx, parsed: OrderImportParse, storeId: string | null): Promise<Map<string, { id: string; number: string }>> {
  const refs = JSON.stringify(parsed.orders.map((o) => o.ref.toLowerCase()));
  const channel = parsed.preset === "generic" ? null : parsed.preset;
  const rows = await tx.execute<{ ref: string; id: string; number: string }>(sql`
    with refs as (select x as ref from jsonb_array_elements_text(${refs}::jsonb) x)
    select r.ref, o.id, coalesce(o.order_number, o.external_order_id, o.store_order_ref) as number
    from refs r join public.orders o on o.tenant_id = app.current_tenant_id() and o.manual_store_id = ${storeId}::uuid
      and lower(btrim(o.store_order_ref)) = r.ref and o.status <> 'cancelled'
    union all
    select r.ref, o.id, coalesce(o.order_number, o.external_order_id)
    from refs r join public.orders o on o.tenant_id = app.current_tenant_id() and o.channel = ${channel}
      and lower(o.external_order_id) = r.ref and (o.status <> 'cancelled' or o.source = 'marketplace')`);
  return new Map(rows.map((r) => [r.ref, { id: r.id, number: r.number }]));
}

/** Pricing refusal of one order -> issue code; anything else is unexpected. */
function pricingIssue(err: unknown): { field: string; code: string } {
  if (err instanceof PricingError) {
    if (err.detail === "unit_price_whole" || err.detail === "unit_price_precision") return { field: "unit_price", code: "too_many_decimals" };
    if (err.code === "price_missing") return { field: "unit_price", code: "price_missing" };
  }
  if (err instanceof TaxEngineError) {
    if (err.code === "discount_exceeds") return { field: "discount", code: "discount_exceeds" };
    if (err.code === "rate_missing") return { field: "sku", code: "tax_rate_missing" };
  }
  if (err instanceof MoneyError) return { field: "unit_price", code: "invalid_decimal" };
  throw err;
}

/** Checks every order against the catalog, stock and existing orders, and prices it with the workspace's tax profile. Reads only. */
export async function analyseOrderImport(tx: DbTx, parsed: OrderImportParse, options: OrderImportOptions): Promise<OrderImportAnalysis> {
  await assertTarget(tx, options);
  const currency = await tenantBaseCurrency(tx);
  const tax = await loadTaxProfile(tx, null);
  const products = await loadProducts(tx, [...new Set(parsed.orders.flatMap((o) => o.lines.map((l) => l.sku)))]);
  const stocked = products.filter((p) => !p.deleted).flatMap((p) => (p.isBundle ? p.components.map((c) => c.productId) : p.trackInventory ? [p.id] : []));
  const stock = await loadStock(tx, options.warehouseId, stocked);
  const existing = await loadExisting(tx, parsed, options.manualStoreId);
  const checked = evaluateOrderImport({ orders: parsed.orders, products, stock, existingRefs: new Set(existing.keys()), confirm: options.confirm });
  const errors: OrderImportIssue[] = [...parsed.errors, ...checked.errors];
  const warnings: OrderImportIssue[] = [...parsed.warnings, ...checked.warnings];

  const transport = parsed.orders.some((o) => o.shippingFee !== null) ? await loadDefaultTransport(tx) : null;
  const lineInputs = [...[...checked.products.values()].map((p) => p.id), ...(transport ? [transport.id] : [])].map((productId) => ({
    productId, description: null, quantity: "1", hsnSac: null, taxCode: null, taxReason: null, saveTaxCodeOnItem: false,
  }));
  const priced = await loadPricedProducts(tx, lineInputs);
  // Marketplace files hold what the buyer paid. Where sales tax is added on top (US, Canada) their prices are net.
  const inclusive = parsed.preset === "generic" ? tax.profile.pricesIncludeTax : !["US_SALES_TAX", "CA_SALES_TAX"].includes(tax.profile.regime);
  const profile = { ...tax.profile, pricesIncludeTax: inclusive };

  const payload: Record<string, unknown>[] = [];
  const orders = parsed.orders.map((order) => {
    const row = order.rows[0];
    const fail = (field: string, code: string, at = row) => errors.push({ row: at, field, code });
    if (order.currency !== null && order.currency !== currency) fail("currency", "currency_mismatch");
    const place = importPlaceOfSupply(profile.regime, profile.sellerCountry, order.address);
    if (place.error) fail("state", "unknown_state");
    // Without a state the tax engine treats the sale as local.
    if (place.missing) warnings.push({ row, field: "state", code: "state_missing" });
    let grandTotal: string | null = null;
    const lines: PricingLineInput[] = [];
    for (const line of order.lines) {
      const product = checked.products.get(line.row);
      if (!product) continue;
      const price = resolveLinePrice(line, currency);
      if ("error" in price) {
        fail(price.error === "discount_exceeds" ? "discount" : "unit_price", price.error, line.row);
        continue;
      }
      lines.push({
        productId: product.id, description: null, quantity: line.quantity, unitPrice: price.unitPrice ?? undefined, discount: price.discount, hsnSac: null, taxCode: null, taxReason: null,
      });
    }
    const complete = lines.length > 0 && lines.length === order.lines.length;
    let shippingFee: string | null = null;
    if (order.shippingFee !== null) {
      if (!transport) warnings.push({ row, field: "shipping_fee", code: "shipping_service_missing" });
      else if (!isCurrencyExact(parseUnits(order.shippingFee), currency)) fail("shipping_fee", "too_many_decimals");
      else {
        shippingFee = order.shippingFee;
        lines.push({
          productId: transport.id, description: null, quantity: "1", unitPrice: shippingFee, discount: "0", hsnSac: null, taxCode: null, taxReason: null,
        });
      }
    }
    if (complete && !place.error) {
      try {
        const doc = priceDocument({
          profile,
          context: {
            currency,
            placeOfSupply: place.code,
            buyerCountry: order.address.countryCode ?? profile.sellerCountry,
            buyerTaxId: null,
            reverseCharge: false,
            cashRounding: false,
          },
          products: priced,
          lines,
          allowPriceOverride: true,
          allowTaxOverride: false,
        });
        grandTotal = doc.totals.grand_total;
        payload.push({
          ref: order.ref,
          order_date: order.orderDate,
          placed_at: order.placedAt,
          currency,
          payment_type: order.paymentType,
          tax_profile_id: tax.id,
          prices_include_tax: inclusive,
          customer: { name: order.customerName, phone: order.customerPhone },
          billing_address: {},
          shipping_address: toRpcAddress({ ...order.address, countryCode: order.address.countryCode ?? profile.sellerCountry }),
          place_of_supply: place.code,
          reverse_charge: doc.reverseCharge,
          supply_type: doc.supplyType,
          lines: doc.lines,
          totals: doc.totals,
        });
      } catch (err) {
        const issue = pricingIssue(err);
        fail(issue.field, issue.code);
      }
    }
    return { order, grandTotal, shippingFee };
  });

  const errorRows = new Set(errors.map((e) => e.row));
  const previews = orders.map(({ order, grandTotal, shippingFee }) => {
    const bad = order.rows.some((r) => errorRows.has(r));
    return {
      ref: order.ref,
      rows: order.rows,
      lineCount: order.lines.length,
      customerName: order.customerName,
      orderDate: order.orderDate ?? order.placedAt,
      paymentType: order.paymentType,
      shippingFee,
      grandTotal: bad ? null : grandTotal,
      status: bad ? ("error" as const) : ("ready" as const),
      existingOrder: existing.get(order.ref.toLowerCase()) ?? null,
    };
  });
  const byRow = (a: OrderImportIssue, b: OrderImportIssue) => a.row - b.row;
  const ready = previews.filter((p) => p.status === "ready");
  return {
    result: {
      preset: parsed.preset,
      summary: {
        totalRows: parsed.totalRows,
        orders: previews.length,
        readyOrders: ready.length,
        skippedRows: parsed.skipped.length,
        errors: errors.length,
        warnings: warnings.length,
        currency,
        grandTotal: formatUnits(sumUnits(ready.map((p) => parseUnits(p.grandTotal ?? "0")))),
      },
      orders: previews,
      errors: errors.sort(byRow),
      warnings: warnings.sort(byRow),
      shortages: checked.shortages,
      skipped: parsed.skipped,
    },
    payload,
  };
}
