import "server-only";

import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { resolveActor } from "@/lib/audit/actor";
import { csvCell } from "@/lib/audit/csv";
import { logAction } from "@/lib/audit/log-action";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { can, type Permission } from "@/lib/auth/rbac";
import { NoTenantSessionError, withTenant, type DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { anyOf, flagIs, oneOf, oneOfIds, oneOfTexts, textKey } from "@/lib/search/compile";
import { defineList, requestFromParams, searchCondition, searchForAudit, searchRows, searchRowsIn } from "@/lib/search/engine";
import { searchFromParams } from "@/lib/search/state";
import { signProductImageUrls } from "@/lib/supabase/storage";
import { isMembershipRole, type MembershipRole } from "@/types";

import {
  nullableRecord,
  stringRecord,
  toProductDTO,
  type BinDTO,
  type BundleAvailabilityDTO,
  type BundleComponentDTO,
  type CatalogMeta,
  type LedgerEntryDTO,
  type ProductDTO,
  type ProductDetailDTO,
  type ProductImageDTO,
  type ProductListResult,
  type ProductMovementsPage,
  type ProductRow,
  type StockAlertDTO,
  type StockLevelDTO,
  type StockLevelListResult,
  type TransferDTO,
  type VariantSummaryDTO,
  type WarehouseDTO,
} from "./dto";
import {
  alertListFiltersSchema,
  ledgerFiltersSchema,
  PRODUCT_PURPOSES,
  productMovementsSchema,
  transferListFiltersSchema,
  type AlertListFilters,
  type ItemKind,
  type ProductPurpose,
  type TransferListFilters,
} from "./schemas";
import { LISTING_SUMMARY_SQL, listedOnSql, stockAttentionSql } from "@/lib/marketplace/store-queries";
import { loadTaxCodes, UNKNOWN_TAX_CODE } from "@/lib/tax/codes";
import { normalizeTaxCode, regimeUsesTaxCodes } from "@/lib/tax/engine";
import { readTaxRates, type TaxCodeTable } from "@/lib/tax/rates";

import { catalogRowType } from "./csv-import";
import type { DimensionUnit, WeightUnit } from "./units";

export class CatalogForbiddenError extends Error {
  constructor(readonly permission: Permission) {
    super(`Missing permission: ${permission}`);
    this.name = "CatalogForbiddenError";
  }
}

export type CatalogReadContext = { role: MembershipRole; costVisible: boolean };

/**
 * Tenant transaction + DB-derived role check. The role comes from `app.current_role()` (signed
 * request context), never from the caller, and decides whether cost columns are selected at all.
 */
export async function withCatalogRead<T>(
  permission: Permission,
  fn: (tx: DbTx, ctx: CatalogReadContext) => Promise<T>
): Promise<T> {
  try {
    return await withTenant(async (tx) => {
      const rows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
      const role = rows[0]?.role;
      if (!isMembershipRole(role) || !can(role, permission)) throw new CatalogForbiddenError(permission);
      return fn(tx, { role, costVisible: can(role, "catalog.view_cost") });
    });
  } catch (err) {
    if (err instanceof NoTenantSessionError) throw new CatalogForbiddenError(permission);
    throw err;
  }
}

async function loadMeta(tx: DbTx, costVisible: boolean): Promise<CatalogMeta> {
  const rows = await tx.execute<{
    base_currency: string | null;
    weight_unit: string | null;
    dimension_unit: string | null;
    timezone: string | null;
  }>(sql`
    select base_currency, weight_unit, dimension_unit, timezone
    from public.tenants where id = app.current_tenant_id()
  `);
  const t = rows[0];
  return {
    currency: t?.base_currency ?? null,
    weightUnit: (t?.weight_unit === "lb" ? "lb" : "kg") as WeightUnit,
    dimensionUnit: (t?.dimension_unit === "in" ? "in" : "cm") as DimensionUnit,
    costVisible,
    timeZone: t?.timezone ?? "UTC",
  };
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------
// Bundles are virtual: floor(min(component available / qty)) per warehouse, summed (app.bundle_available_qty).
/**
 * Units of balance row `b` (product `p`) that sit in expired batches. They are on hand but can never be sold, so
 * `available` leaves them out everywhere and `expired` reports them next to it for a write-off.
 */
const EXPIRED_AT_B = sql`(case when p.track_expiry then app.stock_expired_qty(b.tenant_id, b.warehouse_id, b.product_id) else 0 end)`;
const AVAILABLE_EXPR = sql`(case when p.is_bundle then app.bundle_available_qty(p.tenant_id, p.id, null) else coalesce(s.available, 0) end)`;

function productSelect(costVisible: boolean): SQL {
  // cost_price is only reachable through app.product_costs() (role-checked in SQL; other roles get
  // no rows). Roles without catalog.view_cost never even call it.
  // It answers the full cost of items and Products alike (app.product_full_costs is the one definition).
  const cost = costVisible ? sql`pc.cost_price::text` : sql`null::text`;
  const purchaseCost = costVisible ? sql`pc.purchase_cost::text` : sql`null::text`;
  const componentCost = costVisible ? sql`pc.component_cost::text` : sql`null::text`;
  const extraCost = costVisible ? sql`pc.extra_cost::text` : sql`null::text`;
  const extraCosts = costVisible ? sql`xc.lines` : sql`null::jsonb`;
  const margin = costVisible
    ? sql`case when p.selling_price > 0 and pc.cost_price is not null
            then round((p.selling_price - pc.cost_price) / p.selling_price * 100, 2)::text end`
    : sql`null::text`;
  const costJoin = costVisible
    ? sql`left join lateral app.product_costs(array[p.id]) pc on true
          left join lateral app.product_extra_cost_lines(array[p.id]) xc on true`
    : sql``;
  return sql`
    select
      p.id, p.sku, p.name, p.description, p.brand, p.category, p.barcode, p.barcode_type, p.uom,
      ${cost} as cost_price,
      ${purchaseCost} as purchase_cost,
      ${componentCost} as component_cost,
      ${extraCost} as extra_cost,
      ${extraCosts} as extra_costs,
      ${margin} as margin_pct,
      p.mrp::text as mrp, p.selling_price::text as selling_price,
      p.weight_kg::text as weight_kg, p.length_cm::text as length_cm,
      p.width_cm::text as width_cm, p.height_cm::text as height_cm,
      p.hsn_sac, p.tax_code, p.tax_profile_id, p.reorder_point, p.variant_of, p.variant_attributes,
      p.is_bundle, p.item_kind, p.is_sellable, p.is_transport_service, p.service_tax_mode,
      p.track_inventory, p.track_expiry, p.expiry_warning_days, p.replenishment_mode,
      coalesce(s.expired, 0)::text as expired,
      ${AVAILABLE_EXPR}::text as available,
      coalesce(s.reserved, 0)::text as reserved,
      coalesce(s.damaged, 0)::text as damaged,
      coalesce(s.in_transit, 0)::text as in_transit,
      coalesce(al.n, 0)::int as open_alerts,
      p.created_at, p.updated_at
    from public.products p
    ${costJoin}
    left join lateral (
      select sum(b.available - ${EXPIRED_AT_B}) as available, sum(${EXPIRED_AT_B}) as expired, sum(b.reserved) as reserved,
             sum(b.damaged) as damaged, sum(b.in_transit) as in_transit
      from public.stock_balances b
      where b.tenant_id = p.tenant_id and b.product_id = p.id
    ) s on true
    left join lateral (
      select count(*) as n from public.stock_alerts a
      where a.tenant_id = p.tenant_id and a.product_id = p.id and a.status = 'open'
    ) al on true
  `;
}

/** Which products can be picked for a purpose; the database refuses the rest again on save. */
const PURPOSE_WHERE: Record<ProductPurpose, SQL> = {
  sell: sql`p.is_sellable`,
  purchase: sql`not p.is_bundle and p.item_kind in ('goods', 'associated')`,
  stock: sql`p.track_inventory`,
  component: sql`not p.is_bundle and p.item_kind in ('goods', 'associated')`,
  publish: sql`p.item_kind = 'goods'`,
};

const HAS_CHILDREN = sql`exists (
  select 1 from public.products c
  where c.tenant_id = p.tenant_id and c.variant_of = p.id and c.deleted_at is null)`;
const PRODUCT_KIND: Record<string, SQL> = {
  bundle: sql`p.is_bundle`,
  variant: sql`p.variant_of is not null`,
  parent: HAS_CHILDREN,
  simple: sql`(not p.is_bundle and p.variant_of is null and not ${HAS_CHILDREN})`,
};
const nameOrSku = (term: string) => sql`strpos(lower(p.sku), lower(${term})) > 0 or strpos(lower(p.name), lower(${term})) > 0 or p.barcode = ${term}`;

/** Costs of the whole catalog at once: app.product_costs() per row is slow. Answers nothing to a role without catalog.view_cost. */
const costField = (column: SQL) => ({ where: (test: (value: SQL) => SQL) => sql`p.id in (select pc.product_id from app.product_costs(null) pc where ${test(column)})` });

/** Every `store` with every `listing`: "not listed" with two stores finds what is missing on either. */
function listingSql(listing: readonly string[], stores: readonly string[]): SQL {
  const at = stores.length ? stores : [null];
  return anyOf(
    listing.flatMap((l) => {
      // Boxes, tape and services are never listed, so they are not "missing" anywhere.
      if (l === "nowhere") return [sql`(p.item_kind = 'goods' and not ${listedOnSql(null)})`];
      return at.map((store) => (l === "listed" ? sql`${listedOnSql(store)}` : sql`not ${listedOnSql(store)}`));
    })
  );
}

/** Items, Products, or both (pickers and older links). One definition for list, groups, saved searches and CSV. */
/** AVAILABLE_EXPR without the joins of productSelect. */
const AVAILABLE_NOW = sql`(case when p.is_bundle then app.bundle_available_qty(p.tenant_id, p.id, null)
  else (select coalesce(sum(b.available - ${EXPIRED_AT_B}), 0) from public.stock_balances b where b.tenant_id = p.tenant_id and b.product_id = p.id) end)`;

const productList = (listKey: "catalog_items" | "catalog_products", scope: SQL) =>
  defineList(listKey, "main", {
    read: (fn) => withCatalogRead("catalog.view", (tx, ctx) => fn(tx, ctx.role)),
    select: (role) => productSelect(can(role, "catalog.view_cost")),
    toDto: (r: ProductRow, role) => toProductDTO(r, can(role, "catalog.view_cost")),
    binding: {
      from: sql`public.products p`,
      root: sql`p`,
      base: sql`p.deleted_at is null and ${scope}`,
      q: (_like, term) => nameOrSku(term),
      filters: {
        // Products carry item_kind 'goods' too; a type names items only.
        itemKind: (values) => sql`not p.is_bundle and ${oneOf(sql`p.item_kind`)(values, {})}`,
        kind: (values) => anyOf(values.map((v) => PRODUCT_KIND[v]!)),
        lowStockOnly: flagIs(sql`exists (
          select 1 from public.stock_alerts a
          where a.tenant_id = p.tenant_id and a.product_id = p.id and a.status = 'open')`),
        listing: (values, all) => listingSql(values, all.store ?? []),
        stockAttention: (_values, all) => anyOf((all.store ?? [null]).map((store) => stockAttentionSql(store))),
        tax: (values) =>
          anyOf(
            values.map((v) =>
              v === "none" ? sql`p.tax_code is null` : v === "unknown" ? sql`(${UNKNOWN_TAX_CODE})` : sql`lower(btrim(p.tax_code)) = ${normalizeTaxCode(v.slice("code:".length))}`
            )
          ),
        category: oneOfTexts(sql`p.category`),
        brand: oneOfTexts(sql`p.brand`),
        // A store narrows the two filters above; alone it means "listed there".
        store: (values, all) => (all.listing || all.stockAttention ? sql`true` : listingSql(["listed"], values)),
      },
      fields: {
        sku: sql`p.sku`,
        name: sql`p.name`,
        barcode: sql`p.barcode`,
        hsnSac: sql`p.hsn_sac`,
        taxCode: sql`p.tax_code`,
        category: sql`p.category`,
        brand: sql`p.brand`,
        sellingPrice: sql`p.selling_price`,
        mrp: sql`p.mrp`,
        available: AVAILABLE_NOW,
        reorderPoint: sql`p.reorder_point`,
        createdAt: { at: sql`p.created_at` },
        updatedAt: { at: sql`p.updated_at` },
        costPrice: costField(sql`pc.cost_price`),
        purchaseCost: costField(sql`pc.purchase_cost`),
        extraCost: costField(sql`pc.extra_cost`),
        marginPct: costField(sql`(case when p.selling_price > 0 then round((p.selling_price - pc.cost_price) / p.selling_price * 100, 2) end)`),
      },
      groups: {
        category: { key: textKey(sql`p.category`), label: sql`btrim(p.category)` },
        brand: { key: textKey(sql`p.brand`), label: sql`btrim(p.brand)` },
        // `product`, or the item type.
        type: { key: sql`case when p.is_bundle then 'product' else p.item_kind end` },
        taxCode: { key: textKey(sql`p.tax_code`), label: sql`btrim(p.tax_code)` },
      },
      sorts: { sku: sql`p.sku`, name: sql`lower(p.name)`, updatedAt: sql`p.updated_at`, available: AVAILABLE_NOW, sellingPrice: sql`p.selling_price` },
      tie: sql`p.sku, p.id`,
    },
  });

export const CATALOG_ITEM_LIST = productList("catalog_items", sql`not p.is_bundle`);
export const CATALOG_PRODUCT_LIST = productList("catalog_products", sql`p.is_bundle`);

const productScopeSchema = z.object({ section: z.enum(["items", "products"]).optional(), purpose: z.enum(PRODUCT_PURPOSES).optional() });

/** `section` and `purpose` choose which products are looked at; they are not filters of the search panel. */
function productListFor(input: object) {
  const { section, purpose } = productScopeSchema.parse(input);
  if (!purpose && section) return section === "products" ? CATALOG_PRODUCT_LIST : CATALOG_ITEM_LIST;
  const scope = [...(section ? [section === "products" ? sql`p.is_bundle` : sql`not p.is_bundle`] : []), ...(purpose ? [PURPOSE_WHERE[purpose]] : [])];
  return productList(section === "products" ? "catalog_products" : "catalog_items", scope.length ? sql.join(scope, sql` and `) : sql`true`);
}

/** Paginated catalog list for TanStack Table (server-side filter / sort / page). Filters are named like the URL parameters. */
export async function listProducts(input: object = {}): Promise<ProductListResult> {
  const source = productListFor(input);
  return withCatalogRead("catalog.view", async (tx, ctx) => ({
    ...(await searchRowsIn(tx, source, requestFromParams(source, input), ctx.role)),
    meta: await loadMeta(tx, ctx.costVisible),
  }));
}

/** Currency and cost visibility of the catalog, for a list that was read by lib/search. */
export function getCatalogMeta(): Promise<ProductListResult["meta"]> {
  return withCatalogRead("catalog.view", (tx, ctx) => loadMeta(tx, ctx.costVisible));
}

/** Scanner / quick lookup by exact barcode or SKU (live products only), among those the purpose allows. */
export async function findProductByCode(code: string, purpose: ProductPurpose = "sell"): Promise<ProductDTO | null> {
  const value = code.trim();
  if (value.length === 0 || value.length > 128) return null;
  return withCatalogRead("catalog.view", async (tx, ctx) => {
    const rows = await tx.execute<ProductRow>(sql`
      ${productSelect(ctx.costVisible)}
      where p.deleted_at is null and ${PURPOSE_WHERE[purpose]} and (p.barcode = ${value} or p.sku = ${value})
      order by (p.barcode = ${value}) desc
      limit 1
    `);
    const row = rows[0];
    return row ? toProductDTO(row, ctx.costVisible) : null;
  });
}

type StockLevelRow = {
  warehouse_id: string;
  warehouse_code: string;
  warehouse_name: string;
  is_retail_store: boolean;
  product_id: string;
  sku: string;
  name: string;
  track_expiry: boolean;
  available: string;
  expired: string;
  reserved: string;
  damaged: string;
  in_transit: string;
  reorder_point: string;
  reorder_point_override: string | null;
  reorder_qty: string | null;
  bin_id: string | null;
  bin_code: string | null;
  alert_type: "low_stock" | "out_of_stock" | null;
  last_movement_at: DbTimestamp | null;
};

function toStockLevel(r: StockLevelRow): StockLevelDTO {
  return {
    warehouseId: r.warehouse_id,
    warehouseCode: r.warehouse_code,
    warehouseName: r.warehouse_name,
    isRetailStore: r.is_retail_store,
    productId: r.product_id,
    sku: r.sku,
    name: r.name,
    trackExpiry: r.track_expiry,
    available: r.available,
    expired: r.expired,
    reserved: r.reserved,
    damaged: r.damaged,
    inTransit: r.in_transit,
    reorderPoint: r.reorder_point,
    reorderPointOverride: r.reorder_point_override,
    reorderQty: r.reorder_qty,
    binId: r.bin_id,
    binCode: r.bin_code,
    lowStock: r.alert_type !== null,
    alertType: r.alert_type,
    lastMovementAt: r.last_movement_at === null ? null : toIso(r.last_movement_at),
  };
}

const STOCK_LEVEL_COLUMNS = sql`
  w.id as warehouse_id, w.code as warehouse_code, w.name as warehouse_name, w.is_retail_store,
  p.id as product_id, p.sku, p.name, p.track_expiry,
  (coalesce(b.available, 0) - ${EXPIRED_AT_B})::text as available, ${EXPIRED_AT_B}::text as expired, coalesce(b.reserved, 0)::text as reserved,
  coalesce(b.damaged, 0)::text as damaged, coalesce(b.in_transit, 0)::text as in_transit,
  coalesce(st.reorder_point, p.reorder_point::numeric, 0)::text as reorder_point,
  st.reorder_point::text as reorder_point_override, st.reorder_qty::text as reorder_qty,
  st.bin_id, wb.code as bin_code, a.alert_type, b.last_movement_at
`;

const STOCK_LEVEL_JOINS = sql`
  left join public.warehouse_product_settings st
    on st.tenant_id = w.tenant_id and st.warehouse_id = w.id and st.product_id = p.id
  left join public.warehouse_bins wb
    on wb.tenant_id = st.tenant_id and wb.id = st.bin_id
  left join public.stock_alerts a
    on a.tenant_id = w.tenant_id and a.warehouse_id = w.id and a.product_id = p.id and a.status = 'open'
`;

export async function getProductDetail(productId: string): Promise<ProductDetailDTO | null> {
  if (!isUuid(productId)) return null;
  const id = productId;
  const result = await withCatalogRead("catalog.view", async (tx, ctx) => {
    const rows = await tx.execute<ProductRow>(sql`
      ${productSelect(ctx.costVisible)}
      where p.deleted_at is null and p.id = ${id}
    `);
    const row = rows[0];
    if (!row) return null;

    // Every location, including ones that never held this SKU (zero rows), for the drawer grid.
    const stock = row.track_inventory
      ? await tx.execute<StockLevelRow>(sql`
          select ${STOCK_LEVEL_COLUMNS}
          from public.warehouses w
          join public.products p on p.tenant_id = w.tenant_id and p.id = ${id}
          left join public.stock_balances b
            on b.tenant_id = w.tenant_id and b.warehouse_id = w.id and b.product_id = p.id
          ${STOCK_LEVEL_JOINS}
          order by w.code
        `)
      : [];

    const bundleStock = row.is_bundle
      ? await tx.execute<{ warehouse_id: string; code: string; name: string; available: string }>(sql`
          select w.id as warehouse_id, w.code, w.name, ba.available::text as available
          from app.bundle_available_by_warehouse(app.current_tenant_id(), ${id}, null) ba
          join public.warehouses w on w.id = ba.warehouse_id
          order by w.code
        `)
      : [];

    const variants = await tx.execute<{
      id: string;
      sku: string;
      name: string;
      variant_attributes: Record<string, unknown> | null;
      available: string;
    }>(sql`
      select c.id, c.sku, c.name, c.variant_attributes,
             coalesce((select sum(app.stock_sellable(b.tenant_id, b.warehouse_id, b.product_id)) from public.stock_balances b
                       where b.tenant_id = c.tenant_id and b.product_id = c.id), 0)::text as available
      from public.products c
      where c.variant_of = ${id} and c.deleted_at is null
      order by c.sku
    `);

    const bundle = row.is_bundle
      ? await tx.execute<{
          component_product_id: string;
          sku: string;
          name: string;
          item_kind: ItemKind;
          track_inventory: boolean;
          quantity: string;
          available: string;
          cost_price: string | null;
        }>(sql`
          select bi.component_product_id, c.sku, c.name, c.item_kind, c.track_inventory, bi.quantity::text as quantity,
                 ${ctx.costVisible ? sql`(select pc.cost_price::text from app.product_costs(array[c.id]) pc)` : sql`null::text`} as cost_price,
                 coalesce((select sum(app.stock_sellable(b.tenant_id, b.warehouse_id, b.product_id)) from public.stock_balances b
                           where b.tenant_id = c.tenant_id and b.product_id = c.id), 0)::text as available
          from public.product_bundle_items bi
          join public.products c on c.tenant_id = bi.tenant_id and c.id = bi.component_product_id
          where bi.bundle_product_id = ${id}
          order by (c.item_kind = 'associated'), c.sku
        `)
      : [];

    const images = await tx.execute<{
      id: string;
      storage_path: string;
      content_type: string;
      byte_size: number;
      sort_order: number;
    }>(sql`
      select id, storage_path, content_type, byte_size, sort_order
      from public.product_images where product_id = ${id}
      order by sort_order, created_at
    `);

    const tenant = await tx.execute<{ id: string }>(sql`select app.current_tenant_id() as id`);
    return {
      tenantId: tenant[0]?.id ?? null,
      product: toProductDTO(row, ctx.costVisible),
      meta: await loadMeta(tx, ctx.costVisible),
      stockByWarehouse: stock.map(toStockLevel),
      bundleAvailability: bundleStock.map<BundleAvailabilityDTO>((b) => ({
        warehouseId: b.warehouse_id,
        warehouseCode: b.code,
        warehouseName: b.name,
        available: b.available,
      })),
      variants: variants.map<VariantSummaryDTO>((v) => ({
        id: v.id,
        sku: v.sku,
        name: v.name,
        variantAttributes: stringRecord(v.variant_attributes),
        available: v.available,
      })),
      bundleItems: bundle.map<BundleComponentDTO>((b) => ({
        componentProductId: b.component_product_id,
        sku: b.sku,
        name: b.name,
        itemKind: b.item_kind,
        trackInventory: b.track_inventory,
        quantity: b.quantity,
        available: b.available,
        ...(ctx.costVisible ? { costPrice: b.cost_price } : {}),
      })),
      images,
    };
  });
  if (!result) return null;

  // Sign outside the DB transaction (network call); paths are tenant-scoped by DB CHECK.
  let signed = new Map<string, string | null>();
  if (result.tenantId && result.images.length > 0) {
    signed = await signProductImageUrls(result.tenantId, result.images.map((i) => i.storage_path));
  }
  return {
    product: result.product,
    meta: result.meta,
    stockByWarehouse: result.stockByWarehouse,
    bundleAvailability: result.bundleAvailability,
    variants: result.variants,
    bundleItems: result.bundleItems,
    images: result.images.map<ProductImageDTO>((i) => ({
      id: i.id,
      url: signed.get(i.storage_path) ?? null,
      contentType: i.content_type,
      byteSize: Number(i.byte_size),
      sortOrder: Number(i.sort_order),
    })),
  };
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export type CatalogFacets = { categories: string[]; brands: string[]; tax: TaxCodeTable | null };

/** Distinct categories / brands and the tax codes with their rates, for filters and the product form. */
export async function listCatalogFacets(): Promise<CatalogFacets> {
  return withCatalogRead("catalog.view", async (tx) => {
    // Categories are stored canonical (products_05_normalize_category), so DISTINCT is one entry
    // per category; sorted case-insensitively for the Creatable Category Combobox.
    const rows = await tx.execute<{ kind: "category" | "brand"; value: string }>(sql`
      select kind, value from (
        select 'category' as kind, category as value from public.products
        where deleted_at is null and category is not null group by category
        union all
        select 'brand', brand from public.products
        where deleted_at is null and brand is not null group by brand
      ) f
      order by kind, lower(value), value
      limit 1000
    `);
    return {
      categories: rows.filter((r) => r.kind === "category").map((r) => r.value),
      brands: rows.filter((r) => r.kind === "brand").map((r) => r.value),
      tax: await loadTaxCodes(tx),
    };
  });
}

/** Tax profile options for order and quotation forms, with the codes a line may be changed to. */
export async function listTaxProfileOptions(): Promise<
  { id: string; name: string; countryCode: string; taxRegime: string; isDefault: boolean; taxCodes: TaxCodeTable }[]
> {
  return withCatalogRead("catalog.manage", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      name: string;
      country_code: string;
      tax_regime: string;
      is_default: boolean;
      config: Record<string, unknown> | null;
    }>(sql`
      select id, name, country_code, tax_regime, is_default, config
      from public.tax_profiles order by is_default desc, name
    `);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      countryCode: r.country_code,
      taxRegime: r.tax_regime,
      isDefault: r.is_default,
      taxCodes: { usesCodes: regimeUsesTaxCodes(r.tax_regime), isGst: r.tax_regime === "IN_GST", ...readTaxRates(r.config) },
    }));
  });
}

// ---------------------------------------------------------------------------
// Inventory reads
// ---------------------------------------------------------------------------
/**
 * Available quantity per product at one location (POS / order / quote pickers). Simple SKUs read
 * stock_balances less expired batches; bundles are virtual (app.bundle_available_by_warehouse) and never get balance rows.
 * A missing balance row reads as 0. Caps at 200 ids.
 */
export async function listAvailabilityAt(warehouseId: string, productIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(productIds.filter(isUuid))].slice(0, 200);
  if (!isUuid(warehouseId) || ids.length === 0) return new Map();
  return withCatalogRead("inventory.view", async (tx) => {
    const rows = await tx.execute<{ id: string; available: string }>(sql`
      select p.id,
             (case when p.is_bundle
                then coalesce((select ba.available
                               from app.bundle_available_by_warehouse(p.tenant_id, p.id, array[${warehouseId}::uuid]) ba), 0)
                else app.stock_sellable(p.tenant_id, ${warehouseId}::uuid, p.id)
              end)::text as available
      from public.products p
      where p.deleted_at is null
        and p.id = any(${`{${ids.join(",")}}`}::uuid[])
    `);
    return new Map(rows.map((r) => [r.id, r.available]));
  });
}

/** Per-warehouse x SKU availability grid. Readable by every role (no cost fields). */
const STOCK_AVAILABLE = sql`(coalesce(b.available, 0) - ${EXPIRED_AT_B})`;
const STOCK_FROM = sql`
  public.stock_balances b
  join public.warehouses w on w.tenant_id = b.tenant_id and w.id = b.warehouse_id
  join public.products p on p.tenant_id = b.tenant_id and p.id = b.product_id
  left join public.stock_alerts a
    on a.tenant_id = b.tenant_id and a.warehouse_id = w.id and a.product_id = p.id and a.status = 'open'`;

export const INVENTORY_LIST = defineList("inventory", "main", {
  read: (fn) => withCatalogRead("inventory.view", (tx, ctx) => fn(tx, ctx.role)),
  select: () => sql`
    select ${STOCK_LEVEL_COLUMNS}
    from public.stock_balances b
    join public.warehouses w on w.tenant_id = b.tenant_id and w.id = b.warehouse_id
    join public.products p on p.tenant_id = b.tenant_id and p.id = b.product_id
    ${STOCK_LEVEL_JOINS}`,
  toDto: (r: StockLevelRow) => toStockLevel(r),
  binding: {
    from: STOCK_FROM,
    root: sql`b`,
    key: ["warehouse_id", "product_id"],
    base: sql`p.deleted_at is null and p.track_inventory`,
    q: (_like, term) => nameOrSku(term),
    filters: { warehouseId: oneOfIds(sql`w.id`), lowStockOnly: flagIs(sql`a.id is not null`), category: oneOfTexts(sql`p.category`), brand: oneOfTexts(sql`p.brand`) },
    fields: {
      sku: sql`p.sku`,
      name: sql`p.name`,
      available: STOCK_AVAILABLE,
      reserved: sql`b.reserved`,
      damaged: sql`b.damaged`,
      inTransit: sql`b.in_transit`,
      expired: EXPIRED_AT_B,
      lastMovementAt: { at: sql`b.last_movement_at` },
    },
    groups: {
      warehouse: { key: sql`w.id`, label: sql`w.name` },
      category: { key: textKey(sql`p.category`), label: sql`btrim(p.category)` },
      brand: { key: textKey(sql`p.brand`), label: sql`btrim(p.brand)` },
      alert: { key: sql`a.alert_type` },
    },
    sorts: { warehouse: sql`w.code`, sku: sql`p.sku`, name: sql`lower(p.name)`, available: STOCK_AVAILABLE },
    tie: sql`p.sku, w.code, p.id`,
  },
});

export function listStockLevels(input: object = {}): Promise<StockLevelListResult> {
  return searchRows(INVENTORY_LIST, requestFromParams(INVENTORY_LIST, { pageSize: 50, ...withoutUndefined(input) }, { maxPageSize: 200 }));
}

const withoutUndefined = (input: object): object => Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));

type LedgerRow = {
  id: string;
  seq: string;
  created_at: DbTimestamp;
  warehouse_id: string;
  warehouse_code: string;
  product_id: string;
  sku: string;
  product_deleted: boolean;
  track_expiry: boolean;
  bucket: LedgerEntryDTO["bucket"];
  quantity_delta: string;
  balance_after: string;
  movement_type: LedgerEntryDTO["movementType"];
  reason: string | null;
  notes: string | null;
  reference_type: string | null;
  reference_id: string | null;
  channel: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  movement_group_id: string | null;
  transfer_id: string | null;
  batch_id: string | null;
  batch_number: string | null;
  expiry_date: string | null;
};

const LEDGER_FROM = sql`
  public.stock_ledger sl
  join public.warehouses w on w.tenant_id = sl.tenant_id and w.id = sl.warehouse_id
  join public.products p on p.tenant_id = sl.tenant_id and p.id = sl.product_id`;
const LEDGER_SELECT = sql`
  select sl.id, sl.seq::text as seq, sl.created_at, sl.warehouse_id, w.code as warehouse_code,
         sl.product_id, p.sku, p.deleted_at is not null as product_deleted, p.track_expiry, sl.bucket, sl.quantity_delta::text as quantity_delta,
         sl.balance_after::text as balance_after, sl.movement_type, sl.reason, sl.notes,
         sl.reference_type, sl.reference_id, sl.channel, sl.actor_user_id,
         case when app.current_role() = 'warehouse_staff' then u.full_name
              else coalesce(u.full_name, u.email) end as actor_name, sl.movement_group_id, sl.transfer_id,
         sl.batch_id, sb.batch_number, sb.expiry_date::text as expiry_date
  from public.stock_ledger sl
  join public.warehouses w on w.tenant_id = sl.tenant_id and w.id = sl.warehouse_id
  join public.products p on p.tenant_id = sl.tenant_id and p.id = sl.product_id
  left join public.stock_batches sb on sb.tenant_id = sl.tenant_id and sb.id = sl.batch_id
  left join public.users u on u.id = sl.actor_user_id and u.deleted_at is null`;
/** Warehouse staff never see a colleague's e-mail address. */
const ACTOR_NAME = sql`case when app.current_role() = 'warehouse_staff' then u.full_name else coalesce(u.full_name, u.email) end`;

const toLedgerEntry = (r: LedgerRow): LedgerEntryDTO => ({
  id: r.id,
  seq: r.seq,
  createdAt: toIso(r.created_at),
  warehouseId: r.warehouse_id,
  warehouseCode: r.warehouse_code,
  productId: r.product_id,
  sku: r.sku,
  productDeleted: r.product_deleted,
  bucket: r.bucket,
  quantityDelta: r.quantity_delta,
  balanceAfter: r.balance_after,
  movementType: r.movement_type,
  reason: r.reason,
  notes: r.notes,
  referenceType: r.reference_type,
  referenceId: r.reference_id,
  channel: r.channel,
  actorUserId: r.actor_user_id,
  actorName: r.actor_name,
  operationId: r.movement_group_id,
  transferId: r.transfer_id,
  trackExpiry: r.track_expiry,
  batch: r.batch_id && r.batch_number && r.expiry_date ? { id: r.batch_id, batchNumber: r.batch_number, expiryDate: r.expiry_date } : null,
});

/** Stock roles only; RLS hides the ledger from sales_rep and viewer as well. */
export const LEDGER_LIST = defineList("ledger", "main", {
  read: (fn) => withCatalogRead("inventory.ledger", (tx, ctx) => fn(tx, ctx.role)),
  select: () => LEDGER_SELECT,
  toDto: (r: LedgerRow) => toLedgerEntry(r),
  binding: {
    from: LEDGER_FROM,
    root: sql`sl`,
    base: sql`true`,
    q: (_like, term) => nameOrSku(term),
    filters: {
      movementType: oneOf(sql`sl.movement_type`),
      bucket: oneOf(sql`sl.bucket::text`),
      warehouseId: oneOfIds(sql`sl.warehouse_id`),
      productId: oneOfIds(sql`sl.product_id`),
      transferId: oneOfIds(sql`sl.transfer_id`),
      createdDate: { at: sql`sl.created_at` },
    },
    fields: { sku: sql`p.sku`, name: sql`p.name`, reason: sql`sl.reason`, quantity: sql`sl.quantity_delta`, createdAt: { at: sql`sl.created_at` } },
    groups: {
      movementType: { key: sql`sl.movement_type` },
      bucket: { key: sql`sl.bucket` },
      warehouse: { key: sql`sl.warehouse_id`, label: sql`w.name` },
      product: { key: sql`sl.product_id`, label: sql`p.sku` },
      user: { key: sql`sl.actor_user_id`, lookup: (key) => sql`(select ${ACTOR_NAME} from public.users u where u.id = ${key}::uuid and u.deleted_at is null)` },
      createdDate: { at: sql`sl.created_at` },
    },
    sorts: { createdAt: sql`sl.seq` },
    tie: sql`sl.id`,
  },
});

/** Ledger history, newest first unless sorted the other way. Keyset by seq: `beforeSeq` is the last row of the previous page. */
export async function listLedgerEntries(input: object = {}): Promise<LedgerEntryDTO[]> {
  const { beforeSeq, limit } = ledgerFiltersSchema.pick({ beforeSeq: true, limit: true }).parse(input);
  return LEDGER_LIST.read(async (tx, role) => {
    const { state, where } = await searchCondition(tx, LEDGER_LIST, searchFromParams("ledger", "main", input), role);
    const oldestFirst = state.sort?.dir === "asc";
    const rows = await tx.execute<LedgerRow>(sql`
      ${LEDGER_SELECT} where ${where} ${beforeSeq ? sql`and sl.seq ${oldestFirst ? sql`>` : sql`<`} ${beforeSeq}::bigint` : sql``}
      order by sl.seq ${oldestFirst ? sql`asc` : sql`desc`} limit ${limit}`);
    return rows.map(toLedgerEntry);
  });
}

const MOVEMENTS_PAGE = 20;

/** One page of a product's movements for the drawer. Role check and email rule are those of listLedgerEntries. */
export async function listProductMovements(input: z.input<typeof productMovementsSchema>): Promise<ProductMovementsPage> {
  const { productId, allMovements, beforeSeq } = productMovementsSchema.parse(input);
  const entries = await listLedgerEntries({
    productId,
    movementType: allMovements ? undefined : "adjustment",
    beforeSeq,
    limit: MOVEMENTS_PAGE + 1,
  });
  return {
    hasMore: entries.length > MOVEMENTS_PAGE,
    rows: entries.slice(0, MOVEMENTS_PAGE).map((e) => {
      const { kind, name } = resolveActor({ userId: e.actorUserId, name: e.actorName });
      return {
        seq: e.seq,
        createdAt: e.createdAt,
        actor: { kind, name },
        warehouseCode: e.warehouseCode,
        bucket: e.bucket,
        quantityDelta: e.quantityDelta,
        balanceAfter: e.balanceAfter,
        movementType: e.movementType,
        reason: e.reason,
      };
    }),
  };
}

export async function listTransfers(
  input: Partial<Record<keyof TransferListFilters, unknown>> = {}
): Promise<TransferDTO[]> {
  const f = transferListFiltersSchema.parse(input);
  return withCatalogRead("inventory.ledger", async (tx) => {
    const parts: SQL[] = [sql`true`];
    if (f.status) parts.push(sql`t.status = ${f.status}`);
    if (f.warehouseId) {
      parts.push(sql`(t.from_warehouse_id = ${f.warehouseId} or t.to_warehouse_id = ${f.warehouseId})`);
    }
    const rows = await tx.execute<{
      id: string;
      status: TransferDTO["status"];
      from_warehouse_id: string;
      from_code: string;
      to_warehouse_id: string;
      to_code: string;
      product_id: string;
      sku: string;
      name: string;
      product_deleted: boolean;
      quantity: string;
      received_quantity: string | null;
      damaged_quantity: string | null;
      notes: string | null;
      created_at: DbTimestamp;
      received_at: DbTimestamp | null;
      cancelled_at: DbTimestamp | null;
      batches: TransferDTO["batches"];
    }>(sql`
      select t.id, t.status, t.from_warehouse_id, fw.code as from_code, t.to_warehouse_id, tw.code as to_code,
             t.product_id, p.sku, p.name, p.deleted_at is not null as product_deleted, t.quantity::text as quantity,
             t.received_quantity::text as received_quantity, t.damaged_quantity::text as damaged_quantity,
             t.notes, t.created_at, t.received_at, t.cancelled_at,
             (case when p.track_expiry then coalesce((
                select jsonb_agg(jsonb_build_object('id', x.id, 'batchNumber', x.batch_number, 'expiryDate', x.expiry_date, 'quantity', x.qty::text)
                                 order by x.expiry_date, x.batch_number)
                from (select sb.id, sb.batch_number, sb.expiry_date::text as expiry_date, sum(sl.quantity_delta) as qty
                      from public.stock_ledger sl join public.stock_batches sb on sb.tenant_id = sl.tenant_id and sb.id = sl.batch_id
                      where sl.tenant_id = t.tenant_id and sl.transfer_id = t.id and sl.bucket = 'in_transit' and sl.quantity_delta > 0
                      group by sb.id) x), '[]'::jsonb) else '[]'::jsonb end) as batches
      from public.stock_transfers t
      join public.warehouses fw on fw.tenant_id = t.tenant_id and fw.id = t.from_warehouse_id
      join public.warehouses tw on tw.tenant_id = t.tenant_id and tw.id = t.to_warehouse_id
      join public.products p on p.tenant_id = t.tenant_id and p.id = t.product_id
      where ${sql.join(parts, sql` and `)}
      order by t.created_at desc, t.id
      limit ${f.limit}
    `);
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      fromWarehouseId: r.from_warehouse_id,
      fromWarehouseCode: r.from_code,
      toWarehouseId: r.to_warehouse_id,
      toWarehouseCode: r.to_code,
      productId: r.product_id,
      sku: r.sku,
      name: r.name,
      productDeleted: r.product_deleted,
      quantity: r.quantity,
      receivedQuantity: r.received_quantity,
      damagedQuantity: r.damaged_quantity,
      notes: r.notes,
      createdAt: toIso(r.created_at),
      receivedAt: r.received_at === null ? null : toIso(r.received_at),
      cancelledAt: r.cancelled_at === null ? null : toIso(r.cancelled_at),
      batches: r.batches,
    }));
  });
}

export async function listStockAlerts(
  input: Partial<Record<keyof AlertListFilters, unknown>> = {}
): Promise<StockAlertDTO[]> {
  const f = alertListFiltersSchema.parse(input);
  return withCatalogRead("inventory.view", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      warehouse_id: string;
      warehouse_code: string;
      product_id: string;
      sku: string;
      name: string;
      alert_type: StockAlertDTO["alertType"];
      status: StockAlertDTO["status"];
      threshold: string;
      available_at_open: string;
      available_now: string;
      opened_at: DbTimestamp;
      resolved_at: DbTimestamp | null;
    }>(sql`
      select a.id, a.warehouse_id, w.code as warehouse_code, a.product_id, p.sku, p.name, a.alert_type,
             a.status, a.threshold::text as threshold, a.available_at_open::text as available_at_open,
             a.available_now::text as available_now, a.opened_at, a.resolved_at
      from public.stock_alerts a
      join public.warehouses w on w.tenant_id = a.tenant_id and w.id = a.warehouse_id
      join public.products p on p.tenant_id = a.tenant_id and p.id = a.product_id
      where p.deleted_at is null and a.status = ${f.status}
        and (${f.warehouseId ?? null}::uuid is null or a.warehouse_id = ${f.warehouseId ?? null}::uuid)
      order by a.opened_at desc
      limit ${f.limit}
    `);
    return rows.map((r) => ({
      id: r.id,
      warehouseId: r.warehouse_id,
      warehouseCode: r.warehouse_code,
      productId: r.product_id,
      sku: r.sku,
      name: r.name,
      alertType: r.alert_type,
      status: r.status,
      threshold: r.threshold,
      availableAtOpen: r.available_at_open,
      availableNow: r.available_now,
      openedAt: toIso(r.opened_at),
      resolvedAt: r.resolved_at === null ? null : toIso(r.resolved_at),
    }));
  });
}

export async function listWarehouses(): Promise<WarehouseDTO[]> {
  return withCatalogRead("inventory.view", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      code: string;
      name: string;
      is_retail_store: boolean;
      address: Record<string, unknown> | null;
      bin_count: number;
      created_at: DbTimestamp;
    }>(sql`
      select w.id, w.code, w.name, w.is_retail_store, w.address,
             (select count(*)::int from public.warehouse_bins b
              where b.tenant_id = w.tenant_id and b.warehouse_id = w.id and b.is_active) as bin_count,
             w.created_at
      from public.warehouses w
      order by w.code
    `);
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      isRetailStore: r.is_retail_store,
      address: nullableRecord(r.address),
      binCount: Number(r.bin_count),
      createdAt: toIso(r.created_at),
    }));
  });
}

export async function listBins(warehouseId: string, includeInactive = false): Promise<BinDTO[]> {
  if (!isUuid(warehouseId)) return [];
  const id = warehouseId;
  return withCatalogRead("inventory.view", async (tx) => {
    const rows = await tx.execute<{
      id: string;
      warehouse_id: string;
      code: string;
      name: string | null;
      is_active: boolean;
    }>(sql`
      select id, warehouse_id, code, name, is_active
      from public.warehouse_bins
      where warehouse_id = ${id} and (${includeInactive} or is_active)
      order by code
    `);
    return rows.map((r) => ({
      id: r.id,
      warehouseId: r.warehouse_id,
      code: r.code,
      name: r.name,
      isActive: r.is_active,
    }));
  });
}

// ---------------------------------------------------------------------------
// CSV exports (formula-safe; export.csv action log in the same transaction)
// ---------------------------------------------------------------------------
export const CATALOG_EXPORT_ROW_CAP = 10_000;
/** SQL NUMERIC::text is digits, one optional sign and one optional point; anything else is rejected. */
const NUMERIC_TEXT = /^-?\d+(\.\d+)?$/;

function numericCell(value: string | number | null): string {
  if (value === null) return "";
  const s = String(value);
  if (!NUMERIC_TEXT.test(s)) throw new Error(`Unexpected non-numeric export value: ${s}`);
  return s;
}

function textCell(value: string | null): string {
  return csvCell(value ?? "");
}

export type CsvExport = { csv: string; rowCount: number; truncated: boolean };

export async function exportProductsCsv(input: object = {}): Promise<CsvExport> {
  const source = productListFor(input);
  return withCatalogRead("catalog.export", async (tx, ctx) => {
    const { state, where } = await searchCondition(tx, source, searchFromParams(source.listKey, source.view, input), ctx.role);
    const rows = await tx.execute<
      ProductRow & { parent_sku: string | null; listed_on: string | null; website_quantities: string | null; stock_attention: boolean | null }
    >(sql`
      select q.*, parent.sku as parent_sku, st.listed_on, st.website_quantities, st.stock_attention from (
        ${productSelect(ctx.costVisible)}
        where ${where}
        order by p.sku
        limit ${CATALOG_EXPORT_ROW_CAP + 1}
      ) q
      left join public.products parent on parent.id = q.variant_of
      left join (${LISTING_SUMMARY_SQL}) st on st.product_id = q.id
      order by q.sku
    `);
    const truncated = rows.length > CATALOG_EXPORT_ROW_CAP;
    const kept = truncated ? rows.slice(0, CATALOG_EXPORT_ROW_CAP) : rows;
    const meta = await loadMeta(tx, ctx.costVisible);

    const header = [
      "sku", "name", "barcode", "barcode_type", "uom", "brand", "category", "hsn_sac", "tax_code",
      "currency", "mrp", "selling_price",
      ...(ctx.costVisible ? ["purchase_cost", "extra_cost", "cost_price", "margin_pct"] : []),
      "weight_kg", "length_cm", "width_cm", "height_cm", "reorder_point",
      "is_bundle", "parent_sku", "available", "reserved", "damaged", "in_transit",
      "listed_on", "website_quantities", "stock_needs_attention", "expired", "track_expiry", "replenishment_mode", "type",
    ];
    const lines = [header.join(",")];
    for (const r of kept) {
      lines.push(
        [
          textCell(r.sku), textCell(r.name), textCell(r.barcode), textCell(r.barcode_type), textCell(r.uom),
          textCell(r.brand), textCell(r.category), textCell(r.hsn_sac), textCell(r.tax_code),
          textCell(meta.currency), numericCell(r.mrp), numericCell(r.selling_price),
          ...(ctx.costVisible ? [numericCell(r.purchase_cost), numericCell(r.extra_cost), numericCell(r.cost_price), numericCell(r.margin_pct)] : []),
          numericCell(r.weight_kg), numericCell(r.length_cm), numericCell(r.width_cm), numericCell(r.height_cm),
          numericCell(r.reorder_point ?? 0), r.is_bundle ? "true" : "false", textCell(r.parent_sku),
          numericCell(r.available), numericCell(r.reserved), numericCell(r.damaged), numericCell(r.in_transit),
          textCell(r.listed_on), textCell(r.website_quantities), r.stock_attention ? "true" : "false",
          numericCell(r.expired), r.track_expiry ? "true" : "false", textCell(r.replenishment_mode),
          catalogRowType(r.is_bundle, r.item_kind),
        ].join(",")
      );
    }
    await logAction(tx, {
      action: AUDIT_ACTIONS.exportCsv,
      entityType: "catalog",
      summary: truncated
        ? `Exported catalog CSV (truncated at ${CATALOG_EXPORT_ROW_CAP} rows)`
        : "Exported catalog CSV",
      metadata: {
        export: "catalog_products",
        row_count: kept.length,
        row_cap: CATALOG_EXPORT_ROW_CAP,
        truncated,
        cost_included: ctx.costVisible,
        filters: { section: source.listKey, ...searchForAudit(state) },
      },
    });
    return { csv: lines.join("\r\n") + "\r\n", rowCount: kept.length, truncated };
  });
}

export async function exportStockLevelsCsv(input: object = {}): Promise<CsvExport> {
  return withCatalogRead("inventory.export", async (tx, ctx) => {
    const { state, where } = await searchCondition(tx, INVENTORY_LIST, searchFromParams("inventory", "main", input), ctx.role);
    const rows = await tx.execute<StockLevelRow>(sql`
      select ${STOCK_LEVEL_COLUMNS}
      from public.stock_balances b
      join public.warehouses w on w.tenant_id = b.tenant_id and w.id = b.warehouse_id
      join public.products p on p.tenant_id = b.tenant_id and p.id = b.product_id
      ${STOCK_LEVEL_JOINS}
      where ${where}
      order by w.code, p.sku
      limit ${CATALOG_EXPORT_ROW_CAP + 1}
    `);
    const truncated = rows.length > CATALOG_EXPORT_ROW_CAP;
    const kept = truncated ? rows.slice(0, CATALOG_EXPORT_ROW_CAP) : rows;
    const lines = [
      "warehouse_code,warehouse_name,sku,name,available,reserved,damaged,in_transit,reorder_point,bin,low_stock,expired",
    ];
    for (const r of kept) {
      lines.push(
        [
          textCell(r.warehouse_code), textCell(r.warehouse_name), textCell(r.sku), textCell(r.name),
          numericCell(r.available), numericCell(r.reserved), numericCell(r.damaged), numericCell(r.in_transit),
          numericCell(r.reorder_point), textCell(r.bin_code), r.alert_type ? "true" : "false", numericCell(r.expired),
        ].join(",")
      );
    }
    await logAction(tx, {
      action: AUDIT_ACTIONS.exportCsv,
      entityType: "inventory",
      summary: truncated
        ? `Exported stock levels CSV (truncated at ${CATALOG_EXPORT_ROW_CAP} rows)`
        : "Exported stock levels CSV",
      metadata: {
        export: "stock_levels",
        row_count: kept.length,
        row_cap: CATALOG_EXPORT_ROW_CAP,
        truncated,
        filters: searchForAudit(state),
      },
    });
    return { csv: lines.join("\r\n") + "\r\n", rowCount: kept.length, truncated };
  });
}
