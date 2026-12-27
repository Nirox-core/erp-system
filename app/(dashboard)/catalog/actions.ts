"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction, recordDenied } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import {
  assertFresh,
  CATALOG_WRITERS,
  catalogFailure,
  invalidInput,
  requireRoleLocked,
} from "@/lib/catalog/action-helpers";
import {
  binCreateSchema,
  binUpdateSchema,
  bundleItemsSchema,
  defaultExtraCostsSchema,
  PRODUCT_PURPOSES,
  productCreateSchema,
  productDeleteSchema,
  productImageOrderSchema,
  productImageRemoveSchema,
  productTaxCodeBulkSchema,
  productUpdateSchema,
  warehouseCreateSchema,
  warehouseUpdateSchema,
  type DefaultExtraCostsInput,
  type ItemKind,
  type ServiceTaxMode,
} from "@/lib/catalog/schemas";
import { CatalogForbiddenError, findProductByCode, listAvailabilityAt, listProducts } from "@/lib/catalog/queries";
import {
  CATALOG_IMPORT_MAX_BYTES,
  CatalogImportFileFailure,
  catalogImportKeySchema,
  parseCatalogImport,
  toRpcRows,
  type CatalogImportParseResult,
  type CatalogImportResult,
  type CatalogImportRowResult,
  type CatalogImportRowWarningCode,
} from "@/lib/catalog/csv-import";
import type { ExtraCostLine } from "@/lib/catalog/cost-math";
import type { DefaultExtraCostsDTO, ProductDTO } from "@/lib/catalog/dto";
import { PRODUCT_IMAGE_MAX_BYTES, PRODUCT_IMAGE_MAX_COUNT } from "@/lib/catalog/images";
import { toCm, toKg } from "@/lib/catalog/units";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionFailure, ActionResult, ActionResultWith } from "@/lib/db/errors";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { formatUnits, parseUnits } from "@/lib/money/decimal";
import { sniffImage } from "@/lib/storage/image-sniff";
import { assignableTaxCode, loadTaxCodes, lockedTaxCodeFinder, UnknownTaxCodeError } from "@/lib/tax/codes";
import { normalizeTaxCode } from "@/lib/tax/engine";
import { taxCodeState } from "@/lib/tax/rates";
import { removeProductImageObjects, uploadProductImageObject } from "@/lib/supabase/storage";

type ProductColumns = {
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  barcode: string | null;
  barcode_type: string | null;
  uom: string;
  cost_price: string | null;
  purchase_cost: string | null;
  extra_costs: ExtraCostLine[];
  mrp: string | null;
  selling_price: string | null;
  weight_kg: string | null;
  length_cm: string | null;
  width_cm: string | null;
  height_cm: string | null;
  hsn_sac: string | null;
  tax_code: string | null;
  tax_profile_id: string | null;
  reorder_point: number;
  variant_of: string | null;
  variant_attributes: Record<string, string>;
  track_inventory: boolean;
  track_expiry: boolean;
  expiry_warning_days: number;
  replenishment_mode: string;
  item_kind: ItemKind;
  is_transport_service: boolean;
  service_tax_mode: ServiceTaxMode;
};
/** Columns whose new value can depend on the saved row, or is calculated (cost_price). */
type ResolvedColumns =
  | "track_expiry" | "expiry_warning_days" | "replenishment_mode" | "item_kind" | "is_transport_service" | "service_tax_mode" | "cost_price" | "extra_costs";

type ProductFieldsInput = z.infer<typeof productUpdateSchema>;

const sameTaxCode = (a: string | null, b: string | null): boolean =>
  a === b || (a !== null && b !== null && normalizeTaxCode(a) === normalizeTaxCode(b));

/** Validated input -> DB columns (weights / dimensions converted to canonical kg / cm). */
function toColumns(
  v: Omit<ProductFieldsInput, "productId" | "expectedUpdatedAt" | "trackExpiry" | "expiryWarningDays" | "replenishmentMode" | "itemKind" | "isTransportService" | "serviceTaxMode" | "extraCosts" | "bundleItems">
): Omit<ProductColumns, ResolvedColumns> {
  return {
    sku: v.sku,
    name: v.name,
    description: v.description,
    brand: v.brand,
    category: v.category,
    barcode: v.barcode,
    barcode_type: v.barcode ? v.barcodeType : null,
    uom: v.uom,
    purchase_cost: v.purchaseCost === undefined ? v.costPrice : v.purchaseCost,
    mrp: v.mrp,
    selling_price: v.sellingPrice,
    weight_kg: v.weight === null ? null : toKg(v.weight, v.weightUnit),
    length_cm: v.length === null ? null : toCm(v.length, v.dimensionUnit),
    width_cm: v.width === null ? null : toCm(v.width, v.dimensionUnit),
    height_cm: v.height === null ? null : toCm(v.height, v.dimensionUnit),
    hsn_sac: v.hsnSac,
    tax_code: v.taxCode,
    tax_profile_id: v.taxProfileId,
    reorder_point: v.reorderPoint,
    variant_of: v.variantOf,
    variant_attributes: v.variantAttributes,
    track_inventory: v.trackInventory,
  };
}

const COLUMN_KEYS = [
  "sku", "name", "description", "brand", "category", "barcode", "barcode_type", "uom", "purchase_cost", "extra_costs", "cost_price",
  "mrp", "selling_price", "weight_kg", "length_cm", "width_cm", "height_cm", "hsn_sac", "tax_code",
  "tax_profile_id", "reorder_point", "variant_of", "variant_attributes", "track_inventory",
  "track_expiry", "expiry_warning_days", "replenishment_mode", "item_kind", "is_transport_service", "service_tax_mode",
] as const satisfies readonly (keyof ProductColumns)[];

/** Audit snapshot with an explicit column list (lock metadata like updated_at is excluded). */
function pickColumns(row: ProductColumns): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of COLUMN_KEYS) out[key] = row[key];
  return out;
}

// No cost is column-readable by app_runtime (Phase 5A boundary); catalog writers read them
// through app.product_costs() and app.product_extra_cost_lines(), which answer only tenant_admin / operations_manager.
const PRODUCT_COLUMNS_SQL = sql`
  sku, name, description, brand, category, barcode, barcode_type, uom,
  (select pc.cost_price::text from app.product_costs(array[id]) pc) as cost_price,
  (select pc.purchase_cost::text from app.product_costs(array[id]) pc) as purchase_cost,
  coalesce((select x.lines from app.product_extra_cost_lines(array[id]) x), '[]'::jsonb) as extra_costs,
  mrp::text as mrp, selling_price::text as selling_price,
  weight_kg::text as weight_kg, length_cm::text as length_cm, width_cm::text as width_cm,
  height_cm::text as height_cm, hsn_sac, tax_code, tax_profile_id, reorder_point, variant_of,
  variant_attributes, track_inventory, track_expiry, expiry_warning_days, replenishment_mode,
  item_kind, is_transport_service, service_tax_mode
`;

function revalidateCatalog(): void {
  revalidatePath("/catalog");
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------
export async function createProductAction(
  input: z.input<typeof productCreateSchema>
): Promise<ActionResultWith<{ productId: string }>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.product.create");
  if (!guard.ok) return guard.failure;
  const parsed = productCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const c = toColumns(v);

  let productId: string;
  try {
    productId = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      c.tax_code = await assignableTaxCode(tx, c.tax_code);
      // Tenant from the verified context; validate + SKU-quota triggers run before RLS checks.
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.products (
          tenant_id, sku, name, description, brand, category, barcode, barcode_type, uom,
          purchase_cost, mrp, selling_price, weight_kg, length_cm, width_cm, height_cm,
          hsn_sac, tax_code, tax_profile_id, reorder_point, variant_of, variant_attributes,
          is_bundle, item_kind, is_sellable, is_transport_service, service_tax_mode,
          track_inventory, track_expiry, expiry_warning_days, replenishment_mode
        ) values (
          app.current_tenant_id(), ${c.sku}, ${c.name}, ${c.description}, ${c.brand}, ${c.category},
          ${c.barcode}, ${c.barcode_type}, ${c.uom},
          ${v.isBundle ? null : c.purchase_cost}::numeric, ${c.mrp}::numeric, ${c.selling_price}::numeric,
          ${c.weight_kg}::numeric, ${c.length_cm}::numeric, ${c.width_cm}::numeric, ${c.height_cm}::numeric,
          ${c.hsn_sac}, ${c.tax_code}, ${c.tax_profile_id}::uuid, ${c.reorder_point}, ${c.variant_of}::uuid,
          ${JSON.stringify(c.variant_attributes)}::jsonb, ${v.isBundle},
          ${v.itemKind}, ${v.itemKind !== "associated"}, ${v.isTransportService}, ${v.serviceTaxMode},
          ${c.track_inventory}, ${v.trackExpiry}, ${v.expiryWarningDays}, ${v.replenishmentMode}
        )
        returning id
      `);
      const id = rows[0]?.id;
      if (!id) throw new Error("Product insert returned no id");
      for (const item of v.bundleItems) {
        await tx.execute(sql`
          insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
          values (app.current_tenant_id(), ${id}::uuid, ${item.componentProductId}::uuid, ${item.quantity}::numeric)
        `);
      }
      if (v.isBundle) await checkRecipe(tx);
      if (v.extraCosts.length > 0) await saveExtraCosts(tx, id, v.extraCosts);
      // Read back: the database works out the full cost.
      const created = await lockLiveProduct(tx, id);
      if (!created) throwNotFound();
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogProductCreated,
        entityType: "product",
        entityId: id,
        summary: `Product created: ${c.sku}`,
        after: { ...pickColumns(created), is_bundle: v.isBundle, bundle_items: v.bundleItems },
      });
      return id;
    });
  } catch (err) {
    return catalogFailure(err, "catalog-product-create");
  }
  revalidateCatalog();
  return { ok: true, data: { productId } };
}

type RecipeItem = { componentProductId: string; quantity: string };

async function readRecipe(tx: DbTx, bundleId: string): Promise<RecipeItem[]> {
  const rows = await tx.execute<{ id: string; quantity: string }>(sql`
    select component_product_id as id, trim_scale(quantity)::text as quantity from public.product_bundle_items
    where bundle_product_id = ${bundleId}::uuid order by component_product_id
  `);
  return rows.map((r) => ({ componentProductId: r.id, quantity: r.quantity }));
}

/** Replaces the whole recipe of a locked Product. */
async function replaceRecipe(tx: DbTx, bundleId: string, items: readonly RecipeItem[]): Promise<void> {
  await tx.execute(sql`delete from public.product_bundle_items where bundle_product_id = ${bundleId}::uuid`);
  for (const item of items) {
    await tx.execute(sql`
      insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
      values (app.current_tenant_id(), ${bundleId}::uuid, ${item.componentProductId}::uuid, ${item.quantity}::numeric)
    `);
  }
  await checkRecipe(tx);
}

/** The "at least one selling item" rule waits for the end of the transaction; run it now, so a refusal is a typed error. */
async function checkRecipe(tx: DbTx): Promise<void> {
  await tx.execute(sql`set constraints public.product_bundle_items_selling_item immediate`);
}

/** Replaces every extra cost line; the database recalculates cost_price in the same transaction. */
async function saveExtraCosts(tx: DbTx, productId: string, lines: readonly ExtraCostLine[]): Promise<void> {
  await tx.execute(sql`select app.rpc_product_extra_costs_set(${productId}::uuid, ${JSON.stringify(lines)}::jsonb)`);
}

/** Type columns after an edit: what the form leaves out stays, and service settings go when the item is no longer a service. */
function resolveItemType(
  v: Pick<ProductFieldsInput, "itemKind" | "isTransportService" | "serviceTaxMode" | "purchaseCost">,
  before: Pick<ProductColumns, "item_kind" | "is_transport_service" | "service_tax_mode"> & { is_bundle: boolean }
): Pick<ProductColumns, "item_kind" | "is_transport_service" | "service_tax_mode"> {
  const kind = v.itemKind ?? before.item_kind;
  const service = kind === "service";
  if ((before.is_bundle && kind !== "goods") || (!service && (v.isTransportService || v.serviceTaxMode === "same_as_goods"))) {
    throw Object.assign(new Error("Item type does not allow this"), { code: "22023", detail: "item_kind" });
  }
  if (before.is_bundle && v.purchaseCost) {
    throw Object.assign(new Error("The cost of a Product is calculated"), { code: "22023", detail: "purchase_cost" });
  }
  return {
    item_kind: kind,
    is_transport_service: service && (v.isTransportService ?? before.is_transport_service),
    service_tax_mode: service ? v.serviceTaxMode ?? before.service_tax_mode : "standard",
  };
}

async function lockLiveProduct(tx: DbTx, productId: string): Promise<(ProductColumns & { updated_at: string; is_bundle: boolean }) | null> {
  const rows = await tx.execute<ProductColumns & { updated_at: string; is_bundle: boolean }>(sql`
    select ${PRODUCT_COLUMNS_SQL}, is_bundle, updated_at
    from public.products
    where id = ${productId}::uuid and deleted_at is null
    for update
  `);
  return rows[0] ?? null;
}

function throwNotFound(): never {
  throw Object.assign(new Error("Product not found"), { code: "OM002" });
}

export async function updateProductAction(
  input: z.input<typeof productUpdateSchema>
): Promise<ActionResultWith<{ productId: string; updatedAt: string }>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.product.update");
  if (!guard.ok) return guard.failure;
  const parsed = productUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const c = toColumns(v);

  let updatedAt: string;
  try {
    updatedAt = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      // Lock order: the tax code lock always comes before product rows (see lib/tax/codes.ts).
      const findTaxCode = c.tax_code === null ? null : await lockedTaxCodeFinder(tx);
      // A type change waits for lines being written now. Orders take this lock before the product row, so it comes first here too.
      if (v.itemKind) {
        await tx.execute(sql`
          select pg_advisory_xact_lock(hashtextextended('item_kind:' || p.tenant_id::text, 0))
          from public.products p where p.id = ${v.productId}::uuid and p.deleted_at is null and p.item_kind <> ${v.itemKind}
        `);
      }
      const before = await lockLiveProduct(tx, v.productId);
      if (!before) throwNotFound();
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      if (sameTaxCode(c.tax_code, before.tax_code)) {
        // An old code without a rate stays as it is, so other edits still save.
        c.tax_code = before.tax_code;
      } else if (c.tax_code !== null && findTaxCode) {
        c.tax_code = findTaxCode(c.tax_code);
        if (c.tax_code === null) throw new UnknownTaxCodeError();
      }
      const type = resolveItemType(v, before);
      if (v.bundleItems && !before.is_bundle) {
        throw Object.assign(new Error("Only a Product is made from items"), { code: "22023", detail: "bundle_items" });
      }
      const service = type.item_kind === "service";
      await tx.execute(sql`
        update public.products set
          sku = ${c.sku}, name = ${c.name}, description = ${c.description}, brand = ${c.brand},
          category = ${c.category}, barcode = ${c.barcode}, barcode_type = ${c.barcode_type}, uom = ${c.uom},
          purchase_cost = ${before.is_bundle ? null : c.purchase_cost}::numeric, mrp = ${c.mrp}::numeric, selling_price = ${c.selling_price}::numeric,
          weight_kg = ${c.weight_kg}::numeric, length_cm = ${c.length_cm}::numeric,
          width_cm = ${c.width_cm}::numeric, height_cm = ${c.height_cm}::numeric,
          hsn_sac = ${c.hsn_sac}, tax_code = ${c.tax_code}, tax_profile_id = ${c.tax_profile_id}::uuid,
          reorder_point = ${c.reorder_point}, variant_of = ${c.variant_of}::uuid,
          variant_attributes = ${JSON.stringify(c.variant_attributes)}::jsonb,
          item_kind = ${type.item_kind}, is_sellable = ${type.item_kind !== "associated"},
          is_transport_service = ${type.is_transport_service}, service_tax_mode = ${type.service_tax_mode},
          track_inventory = ${c.track_inventory && !service},
          track_expiry = ${service ? false : v.trackExpiry ?? before.track_expiry},
          expiry_warning_days = ${v.expiryWarningDays ?? before.expiry_warning_days},
          replenishment_mode = ${v.replenishmentMode ?? before.replenishment_mode}
        where id = ${v.productId}::uuid and deleted_at is null
      `);
      const oldRecipe = v.bundleItems ? await readRecipe(tx, v.productId) : null;
      if (v.bundleItems) await replaceRecipe(tx, v.productId, v.bundleItems);
      if (v.extraCosts) await saveExtraCosts(tx, v.productId, v.extraCosts);
      const rows = await tx.execute<ProductColumns & { updated_at: DbTimestamp }>(sql`
        select ${PRODUCT_COLUMNS_SQL}, updated_at from public.products where id = ${v.productId}::uuid
      `);
      const after = rows[0];
      if (!after) throwNotFound();
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogProductUpdated,
        entityType: "product",
        entityId: v.productId,
        summary: `Product updated: ${c.sku}`,
        before: { ...pickColumns(before), ...(oldRecipe ? { bundle_items: oldRecipe } : {}) },
        after: { ...pickColumns(after), ...(oldRecipe ? { bundle_items: await readRecipe(tx, v.productId) } : {}) },
      });
      return toIso(after.updated_at);
    });
  } catch (err) {
    return catalogFailure(err, "catalog-product-update");
  }
  revalidateCatalog();
  return { ok: true, data: { productId: v.productId, updatedAt } };
}

/**
 * Bulk "Set tax code" (null = no code): every chosen product or none, in one transaction with one audit
 * row. A product that changed since the list loaded, or is gone, refuses the whole request.
 */
export async function setProductTaxCodesAction(
  input: z.input<typeof productTaxCodeBulkSchema>
): Promise<ActionResultWith<{ updated: number }>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.product.tax_code_bulk");
  if (!guard.ok) return guard.failure;
  const parsed = productTaxCodeBulkSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const { products } = parsed.data;

  let updated: number;
  try {
    updated = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const taxCode = await assignableTaxCode(tx, parsed.data.taxCode);
      const ids = (rows: { id: string }[]) => sql.join(rows.map((r) => sql`${r.id}::uuid`), sql`, `);
      // Fixed lock order, so two overlapping bulk saves wait for each other instead of deadlocking.
      const rows = await tx.execute<{ id: string; sku: string; tax_code: string | null; updated_at: DbTimestamp }>(sql`
        select id, sku, tax_code, updated_at from public.products
        where id in (${ids(products.map((p) => ({ id: p.productId })))}) and deleted_at is null
        order by id for update
      `);
      const current = new Map(rows.map((r) => [r.id, r]));
      for (const p of products) {
        const row = current.get(p.productId.toLowerCase());
        if (!row) throwNotFound();
        assertFresh(row.updated_at, p.expectedUpdatedAt);
      }
      const changed = rows.filter((r) => r.tax_code !== taxCode);
      if (changed.length === 0) return 0;
      const res = await tx.execute(sql`
        update public.products set tax_code = ${taxCode} where id in (${ids(changed)}) and deleted_at is null
      `);
      if (res.count !== changed.length) throw Object.assign(new Error("Bulk tax code update not permitted"), { code: "42501" });
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogTaxCodeBulkSet,
        entityType: "product",
        summary: `Tax code set to ${taxCode ?? "none"} on ${changed.length} product(s)`,
        // "" = no code: the audit redaction in SQL stores a nested null as {}.
        before: { products: changed.map((r) => ({ id: r.id, sku: r.sku, tax_code: r.tax_code ?? "" })) },
        after: { products: changed.map((r) => ({ id: r.id, sku: r.sku, tax_code: taxCode ?? "" })) },
        metadata: { count: changed.length },
      });
      return changed.length;
    });
  } catch (err) {
    return catalogFailure(err, "catalog-product-tax-code-bulk");
  }
  revalidateCatalog();
  return { ok: true, data: { updated } };
}

export async function deleteProductAction(input: z.input<typeof productDeleteSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("catalog.manage", "catalog.product.delete");
  if (!guard.ok) return guard.failure;
  const parsed = productDeleteSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const before = await lockLiveProduct(tx, v.productId);
      if (!before) throwNotFound();
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      // products_10_validate refuses (OM020) while stock, live variants, or bundle use remain.
      await tx.execute(sql`
        update public.products set deleted_at = now()
        where id = ${v.productId}::uuid and deleted_at is null
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogProductDeleted,
        entityType: "product",
        entityId: v.productId,
        summary: `Product deleted: ${before.sku}`,
        before: { sku: before.sku, name: before.name, deleted_at: null },
        after: { sku: before.sku, name: before.name, deleted_at: "now" },
      });
    });
  } catch (err) {
    return catalogFailure(err, "catalog-product-delete");
  }
  revalidateCatalog();
  return { ok: true };
}

/**
 * Extra cost lines offered on every new item and Product (admins and operations managers). They prefill the form only:
 * changing them never touches the cost of an existing product.
 */
export async function getTenantDefaultExtraCosts(): Promise<ActionResultWith<DefaultExtraCostsDTO>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.default_extra_costs.view");
  if (!guard.ok) return guard.failure;
  try {
    return { ok: true, data: await withTenant(readDefaultExtraCosts) };
  } catch (err) {
    return catalogFailure(err, "catalog-default-extra-costs-read");
  }
}

async function readDefaultExtraCosts(tx: DbTx): Promise<DefaultExtraCostsDTO> {
  const rows = await tx.execute<{ r: DefaultExtraCostsDTO }>(sql`select app.tenant_default_extra_cost_lines() as r`);
  if (!rows[0]?.r) throw new Error("Default extra costs returned no row");
  return rows[0].r;
}

export async function saveTenantDefaultExtraCostsAction(
  lines: DefaultExtraCostsInput["lines"],
  expectedUpdatedAt: DefaultExtraCostsInput["expectedUpdatedAt"]
): Promise<ActionResultWith<DefaultExtraCostsDTO>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.default_extra_costs.update");
  if (!guard.ok) return guard.failure;
  const parsed = defaultExtraCostsSchema.safeParse({ lines, expectedUpdatedAt });
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  let saved: DefaultExtraCostsDTO;
  try {
    saved = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const before = await readDefaultExtraCosts(tx);
      // Refuses a stale list (OM041) under a lock, so `before` is what this save replaces.
      const rows = await tx.execute<{ r: DefaultExtraCostsDTO }>(sql`
        select app.rpc_tenant_default_extra_costs_set(${JSON.stringify(v.lines)}::jsonb, ${v.expectedUpdatedAt}::timestamptz) as r
      `);
      if (!rows[0]?.r) throw new Error("Default extra costs save returned no row");
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogDefaultExtraCostsUpdated,
        entityType: "tenant",
        summary: `Default extra costs updated: ${v.lines.length} line(s)`,
        before: { extra_costs: before.lines },
        after: { extra_costs: rows[0].r.lines },
      });
      return rows[0].r;
    });
  } catch (err) {
    return catalogFailure(err, "catalog-default-extra-costs-update");
  }
  revalidateCatalog();
  return { ok: true, data: saved };
}

export async function setBundleItemsAction(input: z.input<typeof bundleItemsSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("catalog.manage", "catalog.bundle.update");
  if (!guard.ok) return guard.failure;
  const parsed = bundleItemsSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const bundle = await lockLiveProduct(tx, v.bundleProductId);
      if (!bundle || !bundle.is_bundle) throwNotFound();
      const before = await readRecipe(tx, v.bundleProductId);
      await replaceRecipe(tx, v.bundleProductId, v.items);
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogBundleUpdated,
        entityType: "product",
        entityId: v.bundleProductId,
        summary: `Bundle components updated: ${bundle.sku}`,
        before: { components: before.map((r) => ({ product_id: r.componentProductId, quantity: r.quantity })) },
        after: { components: v.items.map((i) => ({ product_id: i.componentProductId, quantity: i.quantity })) },
      });
    });
  } catch (err) {
    return catalogFailure(err, "catalog-bundle-update");
  }
  revalidateCatalog();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Product images (private bucket; magic-byte validated; signed URLs on read)
// ---------------------------------------------------------------------------
export async function uploadProductImageAction(
  formData: FormData
): Promise<ActionResultWith<{ imageId: string; imageCount: number; remainingSlots: number }>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.image.upload");
  if (!guard.ok) return guard.failure;
  const { session } = guard;

  const productId = z.guid().safeParse(formData.get("productId"));
  if (!productId.success) return invalidInput(productId.error);
  const file = formData.get("image");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: "invalid_input", fieldErrors: { image: ["required"] } };
  }
  if (file.size > PRODUCT_IMAGE_MAX_BYTES) {
    return { ok: false, error: "invalid_input", fieldErrors: { image: ["too_large"] } };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniffImage(bytes);
  if (!kind) return { ok: false, error: "invalid_input", fieldErrors: { image: ["unsupported_type"] } };

  // Check role, product and the image cap before writing the Storage object, so a demoted user or
  // a full product never leaves an orphaned upload. The insert below re-checks all three.
  try {
    const count = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const rows = await tx.execute<{ n: number }>(sql`
        select count(i.id)::int as n from public.products p
        left join public.product_images i on i.product_id = p.id
        where p.id = ${productId.data}::uuid and p.deleted_at is null
        group by p.id
      `);
      if (!rows[0]) throwNotFound();
      return rows[0].n;
    });
    if (count >= PRODUCT_IMAGE_MAX_COUNT) {
      return { ok: false, error: "invalid_input", fieldErrors: { image: ["limit_reached"] } };
    }
  } catch (err) {
    return catalogFailure(err, "catalog-image-upload-precheck");
  }

  // Path is built from the verified session tenant + validated product id, never from input names.
  const path = `${session.tenantId}/products/${productId.data}/${randomUUID()}.${kind.ext}`;
  await uploadProductImageObject(session.tenantId, productId.data, path, bytes, kind.mime);

  let result: { imageId: string; imageCount: number };
  try {
    result = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const product = await lockLiveProduct(tx, productId.data);
      if (!product) throwNotFound();
      // product_images_limit trigger caps at 8 per product (serialised by the row lock above).
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.product_images (tenant_id, product_id, storage_path, content_type, byte_size, sort_order)
        values (
          app.current_tenant_id(), ${productId.data}::uuid, ${path}, ${kind.mime}, ${bytes.byteLength},
          (select coalesce(max(sort_order) + 1, 0) from public.product_images where product_id = ${productId.data}::uuid)
        )
        returning id
      `);
      const id = rows[0]?.id;
      if (!id) throw new Error("Image insert returned no id");
      const counted = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from public.product_images where product_id = ${productId.data}::uuid
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogImageAdded,
        entityType: "product",
        entityId: productId.data,
        summary: `Image added to ${product.sku}`,
        metadata: { image_id: id, content_type: kind.mime, byte_size: bytes.byteLength },
      });
      return { imageId: id, imageCount: counted[0]?.n ?? 0 };
    });
  } catch (err) {
    await removeProductImageObjects(session.tenantId, [path]).catch((cleanupErr: unknown) =>
      console.error("[catalog] orphaned product image cleanup failed", cleanupErr)
    );
    const failure = catalogFailure(err, "catalog-image-upload");
    // Lost a race for the last slot: same field error as the pre-check.
    if (failure.fieldErrors?.image_limit) {
      return { ok: false, error: "invalid_input", fieldErrors: { image: ["limit_reached"] } };
    }
    return failure;
  }
  revalidateCatalog();
  return {
    ok: true,
    data: {
      ...result,
      remainingSlots: Math.max(PRODUCT_IMAGE_MAX_COUNT - result.imageCount, 0),
    },
  };
}

export async function removeProductImageAction(input: z.input<typeof productImageRemoveSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("catalog.manage", "catalog.image.remove");
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const parsed = productImageRemoveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  let removedPath: string;
  try {
    removedPath = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const rows = await tx.execute<{ storage_path: string }>(sql`
        delete from public.product_images
        where id = ${v.imageId}::uuid and product_id = ${v.productId}::uuid
        returning storage_path
      `);
      const path = rows[0]?.storage_path;
      if (!path) throwNotFound();
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogImageRemoved,
        entityType: "product",
        entityId: v.productId,
        summary: "Product image removed",
        metadata: { image_id: v.imageId },
      });
      return path;
    });
  } catch (err) {
    return catalogFailure(err, "catalog-image-remove");
  }
  // Object removal after commit: a failure leaves an unreferenced private object (logged), never a broken row.
  await removeProductImageObjects(session.tenantId, [removedPath]).catch((cleanupErr: unknown) =>
    console.error("[catalog] product image object cleanup failed", cleanupErr)
  );
  revalidateCatalog();
  return { ok: true };
}

export async function reorderProductImagesAction(input: z.input<typeof productImageOrderSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("catalog.manage", "catalog.image.reorder");
  if (!guard.ok) return guard.failure;
  const parsed = productImageOrderSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  if (new Set(v.imageIds).size !== v.imageIds.length) {
    return { ok: false, error: "invalid_input", fieldErrors: { imageIds: ["duplicate"] } };
  }

  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const product = await lockLiveProduct(tx, v.productId);
      if (!product) throwNotFound();
      const existing = await tx.execute<{ id: string }>(sql`
        select id from public.product_images where product_id = ${v.productId}::uuid
      `);
      const known = new Set(existing.map((r) => r.id));
      if (existing.length !== v.imageIds.length || v.imageIds.some((id) => !known.has(id))) {
        throw Object.assign(new Error("Image set changed"), { code: "OM002" });
      }
      for (const [index, id] of v.imageIds.entries()) {
        await tx.execute(sql`
          update public.product_images set sort_order = ${index}
          where id = ${id}::uuid and product_id = ${v.productId}::uuid
        `);
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogProductUpdated,
        entityType: "product",
        entityId: v.productId,
        summary: `Image order changed: ${product.sku}`,
        metadata: { image_order: v.imageIds },
      });
    });
  } catch (err) {
    return catalogFailure(err, "catalog-image-reorder");
  }
  revalidateCatalog();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Locations: warehouses / stores and bins
// ---------------------------------------------------------------------------
type AddressInput = z.infer<typeof warehouseCreateSchema>["address"];

function addressJson(address: AddressInput): string {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(address)) {
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return JSON.stringify(out);
}

export async function createWarehouseAction(
  input: z.input<typeof warehouseCreateSchema>
): Promise<ActionResultWith<{ warehouseId: string }>> {
  const guard = await guardTenantAction("locations.manage", "inventory.warehouse.create");
  if (!guard.ok) return guard.failure;
  const parsed = warehouseCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  let warehouseId: string;
  try {
    warehouseId = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      // warehouses_plan_quota: foreign tenant refused before the per-tenant quota lock (OM011 on limit).
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.warehouses (tenant_id, code, name, is_retail_store, address)
        values (app.current_tenant_id(), ${v.code}, ${v.name}, ${v.isRetailStore}, ${addressJson(v.address)}::jsonb)
        returning id
      `);
      const id = rows[0]?.id;
      if (!id) throw new Error("Warehouse insert returned no id");
      await logAction(tx, {
        action: AUDIT_ACTIONS.locationCreated,
        entityType: "warehouse",
        entityId: id,
        summary: `Location added: ${v.code}`,
        after: { code: v.code, name: v.name, is_retail_store: v.isRetailStore, address: v.address },
      });
      return id;
    });
  } catch (err) {
    return catalogFailure(err, "inventory-warehouse-create");
  }
  revalidateCatalog();
  revalidatePath("/settings");
  return { ok: true, data: { warehouseId } };
}

export async function updateWarehouseAction(input: z.input<typeof warehouseUpdateSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("locations.manage", "inventory.warehouse.update");
  if (!guard.ok) return guard.failure;
  const parsed = warehouseUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const before = await tx.execute<{ code: string; name: string; is_retail_store: boolean; address: unknown }>(sql`
        select code, name, is_retail_store, address from public.warehouses
        where id = ${v.warehouseId}::uuid for update
      `);
      const row = before[0];
      if (!row) throw Object.assign(new Error("Warehouse not found"), { code: "OM002" });
      await tx.execute(sql`
        update public.warehouses set
          name = ${v.name}, is_retail_store = ${v.isRetailStore}, address = ${addressJson(v.address)}::jsonb
        where id = ${v.warehouseId}::uuid
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.locationUpdated,
        entityType: "warehouse",
        entityId: v.warehouseId,
        summary: `Location updated: ${row.code}`,
        before: { name: row.name, is_retail_store: row.is_retail_store, address: row.address },
        after: { name: v.name, is_retail_store: v.isRetailStore, address: JSON.parse(addressJson(v.address)) as unknown },
      });
    });
  } catch (err) {
    return catalogFailure(err, "inventory-warehouse-update");
  }
  revalidateCatalog();
  revalidatePath("/settings");
  return { ok: true };
}

export async function createBinAction(
  input: z.input<typeof binCreateSchema>
): Promise<ActionResultWith<{ binId: string }>> {
  const guard = await guardTenantAction("locations.manage", "inventory.bin.create");
  if (!guard.ok) return guard.failure;
  const parsed = binCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  let binId: string;
  try {
    binId = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      // Composite FK (tenant_id, warehouse_id): a foreign warehouse id fails as not_found (23503).
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.warehouse_bins (tenant_id, warehouse_id, code, name)
        values (app.current_tenant_id(), ${v.warehouseId}::uuid, ${v.code}, ${v.name})
        returning id
      `);
      const id = rows[0]?.id;
      if (!id) throw new Error("Bin insert returned no id");
      await logAction(tx, {
        action: AUDIT_ACTIONS.locationBinCreated,
        entityType: "warehouse",
        entityId: v.warehouseId,
        summary: `Bin added: ${v.code}`,
        after: { bin_id: id, code: v.code, name: v.name },
      });
      return id;
    });
  } catch (err) {
    return catalogFailure(err, "inventory-bin-create");
  }
  revalidateCatalog();
  return { ok: true, data: { binId } };
}

export async function updateBinAction(input: z.input<typeof binUpdateSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("locations.manage", "inventory.bin.update");
  if (!guard.ok) return guard.failure;
  const parsed = binUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const before = await tx.execute<{ warehouse_id: string; code: string; name: string | null; is_active: boolean }>(sql`
        select warehouse_id, code, name, is_active from public.warehouse_bins
        where id = ${v.binId}::uuid for update
      `);
      const row = before[0];
      if (!row) throw Object.assign(new Error("Bin not found"), { code: "OM002" });
      await tx.execute(sql`
        update public.warehouse_bins set name = ${v.name}, is_active = ${v.isActive}
        where id = ${v.binId}::uuid
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.locationBinUpdated,
        entityType: "warehouse",
        entityId: row.warehouse_id,
        summary: `Bin updated: ${row.code}`,
        before: { name: row.name, is_active: row.is_active },
        after: { name: v.name, is_active: v.isActive },
      });
    });
  } catch (err) {
    return catalogFailure(err, "inventory-bin-update");
  }
  revalidateCatalog();
  return { ok: true };
}

export type ProductSearchHit = {
  id: string;
  sku: string;
  name: string;
  barcode: string | null;
  sellingPrice: string | null;
  currency: string | null;
  available: string;
  uom: string;
  isBundle: boolean;
  itemKind: ItemKind;
  isTransportService: boolean;
  serviceTaxMode: ServiceTaxMode;
  /** false: nothing is counted, so `available` says nothing (services, uncounted boxes). Products are counted by component. */
  trackInventory: boolean;
  /** Stock forms ask for a batch when this product comes in or is counted. */
  trackExpiry: boolean;
  /** Full cost of one unit, only when picking the items of a Product and only for roles with catalog.view_cost. */
  costPrice?: string | null;
  /** Only for purchases: the rate of the item's tax code, or the workspace's default rate. A starting value, null when there is none. */
  defaultTaxRate?: string | null;
};

const productSearchSchema = z.object({
  q: z.string().trim().min(1).max(80),
  warehouseId: z.preprocess(
    (value) => (value === "" || value === undefined ? undefined : value),
    z.guid().optional()
  ),
  /** Which item types fit where the product is used; selling places by default. */
  purpose: z.enum(PRODUCT_PURPOSES).default("sell"),
});

function toSearchHit(product: ProductDTO, currency: string | null, available?: string): ProductSearchHit {
  return {
    id: product.id,
    sku: product.sku,
    name: product.name,
    barcode: product.barcode,
    sellingPrice: product.sellingPrice,
    currency,
    available: available ?? product.stock.available,
    uom: product.uom,
    isBundle: product.isBundle,
    itemKind: product.itemKind,
    isTransportService: product.isTransportService,
    serviceTaxMode: product.serviceTaxMode,
    trackInventory: product.trackInventory,
    trackExpiry: product.trackExpiry,
  };
}

/** Per-location availability; bundles report their virtual (buildable) quantity. */
async function availabilityFor(warehouseId: string | undefined, productIds: string[]): Promise<Map<string, string>> {
  if (!warehouseId || productIds.length === 0) return new Map();
  return listAvailabilityAt(warehouseId, productIds);
}

/** Rate a purchase line starts with. An item whose code has no rate gets the default rate, as on a bill. */
async function purchaseTaxRates(purpose: string, products: readonly ProductDTO[]): Promise<(p: ProductDTO) => { defaultTaxRate?: string | null }> {
  if (purpose !== "purchase" || products.length === 0) return () => ({});
  const table = await withTenant(loadTaxCodes);
  return (p) => {
    const state = taxCodeState(p.taxCode, table);
    return { defaultTaxRate: state.kind === "known" ? state.rate : (table?.defaultRate ?? null) };
  };
}

/** Server-side SKU / name search for comboboxes. No cost or margin, except the cost of items while building a Product (cost roles). */
export async function searchProductsAction(
  input: z.input<typeof productSearchSchema>
): Promise<ActionResultWith<ProductSearchHit[]>> {
  const guard = await guardTenantAction("catalog.view", "catalog.search");
  if (!guard.ok) return guard.failure;
  const parsed = productSearchSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const list = await listProducts({ q: parsed.data.q, purpose: parsed.data.purpose, page: 1, pageSize: 20 });
    const stock = await availabilityFor(
      parsed.data.warehouseId,
      list.rows.map((row) => row.id)
    );
    const taxRate = await purchaseTaxRates(parsed.data.purpose, list.rows);
    return {
      ok: true,
      data: list.rows.map((row) => ({
        ...toSearchHit(row, list.meta.currency, stock.get(row.id)),
        ...taxRate(row),
        ...(parsed.data.purpose === "component" && row.costVisible ? { costPrice: row.costPrice } : {}),
      })),
    };
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return { ok: false, error: "forbidden" };
    console.error("[catalog-search] lookup failed", err);
    throw err;
  }
}

const lookupSchema = z.object({
  code: z.string().trim().min(1).max(128),
  warehouseId: z.preprocess(
    (value) => (value === "" || value === undefined ? undefined : value),
    z.guid().optional()
  ),
  /** Which item types fit where the product is used; selling places by default. */
  purpose: z.enum(PRODUCT_PURPOSES).default("sell"),
});

/** Exact barcode or SKU lookup for the POS scanner and order lines. */
export async function lookupProductAction(
  input: z.input<typeof lookupSchema>
): Promise<ActionResultWith<ProductSearchHit | null>> {
  const guard = await guardTenantAction("catalog.view", "catalog.lookup");
  if (!guard.ok) return guard.failure;
  const parsed = lookupSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const product = await findProductByCode(parsed.data.code, parsed.data.purpose);
    if (!product) return { ok: true, data: null };
    const stock = await availabilityFor(parsed.data.warehouseId, [product.id]);
    const meta = await listProducts({ q: product.sku, page: 1, pageSize: 1 });
    const taxRate = await purchaseTaxRates(parsed.data.purpose, [product]);
    return { ok: true, data: { ...toSearchHit(product, meta.meta.currency, stock.get(product.id)), ...taxRate(product) } };
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return { ok: false, error: "forbidden" };
    console.error("[catalog-lookup] lookup failed", err);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Bulk catalog + stock-in CSV import (preview = dry run, commit = all rows or none)
// ---------------------------------------------------------------------------
const CSV_MIME_TYPES = new Set(["", "text/csv", "text/plain", "application/csv", "application/vnd.ms-excel"]);

type SqlImportRow = {
  row: number;
  sku: string;
  action: CatalogImportRowResult["action"];
  warehouse_code: string | null;
  stock_qty: string | null;
  batch_number: string | null;
  expiry_date: string | null;
  product_id: string | null;
  is_bundle: boolean;
  bundle_items: { sku: string; product_id: string | null; quantity: number }[] | null;
  errors: { field: string; code: string; sku?: string }[];
  warnings: CatalogImportRowWarningCode[];
};

type SqlImportResult = {
  status: CatalogImportResult["status"];
  batch_id: string | null;
  summary: {
    total_rows: number;
    create: number;
    stock_in: number;
    noop: number;
    errors: number;
    units_in: string;
    bundle_create: number;
    bundle_update: number;
  };
  rows: SqlImportRow[];
};

function fileFailure(code: string, column: string | null = null): ActionFailure {
  return { ok: false, error: "invalid_input", detail: column, fieldErrors: { file: [code] } };
}

type ImportFileRead = { failure: ActionFailure } | { parsed: CatalogImportParseResult };

/** Read + shape-validate the uploaded CSV (no DB access). */
async function readImportFile(formData: FormData): Promise<ImportFileRead> {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { failure: fileFailure("empty") };
  if (file.size > CATALOG_IMPORT_MAX_BYTES) return { failure: fileFailure("too_large") };
  if (!CSV_MIME_TYPES.has(file.type) || !/\.csv$/i.test(file.name)) return { failure: fileFailure("unsupported_type") };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  } catch (err) {
    if (err instanceof TypeError) return { failure: fileFailure("binary") };
    throw err;
  }
  try {
    return { parsed: parseCatalogImport(text) };
  } catch (err) {
    if (err instanceof CatalogImportFileFailure) return { failure: fileFailure(err.code, err.column) };
    throw err;
  }
}

function mergeImportResult(
  res: SqlImportResult | null,
  invalid: CatalogImportRowResult[],
  totalRows: number,
  status: CatalogImportResult["status"]
): CatalogImportResult {
  const dbRows: CatalogImportRowResult[] = (res?.rows ?? []).map((r) => ({
    row: r.row,
    sku: r.sku,
    action: r.action,
    warehouseCode: r.warehouse_code,
    stockQty: r.stock_qty,
    batchNumber: r.batch_number,
    expiryDate: r.expiry_date,
    productId: r.product_id,
    isBundle: r.is_bundle,
    bundleItems: r.bundle_items
      ? r.bundle_items.map((c) => ({ sku: c.sku, productId: c.product_id, quantity: c.quantity }))
      : null,
    errors: r.errors,
    warnings: r.warnings,
  }));
  const s = res?.summary;
  return {
    status,
    batchId: res?.batch_id ?? null,
    summary: {
      totalRows,
      create: s?.create ?? 0,
      stockIn: s?.stock_in ?? 0,
      noop: s?.noop ?? 0,
      errors: (s?.errors ?? 0) + invalid.length,
      unitsIn: s?.units_in ?? "0.0000",
      bundleCreate: s?.bundle_create ?? 0,
      bundleUpdate: s?.bundle_update ?? 0,
    },
    rows: [...dbRows, ...invalid].sort((a, b) => a.row - b.row),
  };
}

/**
 * New SKUs may not bring in a tax code without a rate. Existing SKUs ignore the tax_code column, so only
 * `create` rows count. Marks them as errors on a dry-run result; returns how many.
 */
function rejectUnknownTaxCodes(res: SqlImportResult, unknown: ReadonlySet<number>): number {
  const bad = res.rows.filter((r) => r.action === "create" && unknown.has(r.row));
  for (const r of bad) {
    r.action = "error";
    r.errors = [...r.errors, { field: "tax_code", code: "unknown_tax_code" }];
    res.summary.create -= 1;
    res.summary.errors += 1;
    if (r.is_bundle) res.summary.bundle_create -= 1;
    if (r.stock_qty !== null) res.summary.units_in = formatUnits(parseUnits(res.summary.units_in) - parseUnits(r.stock_qty));
  }
  return bad.length;
}

async function runCatalogImport(
  formData: FormData,
  commit: boolean
): Promise<ActionResultWith<CatalogImportResult>> {
  const target = commit ? "catalog.import.commit" : "catalog.import.preview";
  const guard = await guardTenantAction("catalog.manage", target);
  if (!guard.ok) return guard.failure;
  const { session } = guard;

  let key: string | null = null;
  if (commit) {
    const parsedKey = catalogImportKeySchema.safeParse(formData.get("idempotencyKey"));
    if (!parsedKey.success) return { ok: false, error: "invalid_input", fieldErrors: { idempotencyKey: ["invalid"] } };
    key = parsedKey.data;
  }

  const read = await readImportFile(formData);
  if ("failure" in read) return read.failure;
  const { parsed } = read;

  // Stock quantities post ledger movements: the caller also needs inventory.adjust.
  if (parsed.rows.some((r) => r.stock_qty !== null) && !can(session.role, "inventory.adjust")) {
    await recordDenied(session, "inventory.adjust", target);
    return { ok: false, error: "forbidden" };
  }

  // Shape errors block a commit; the valid rows are still classified so the user sees every issue.
  const applyRows = commit && parsed.invalid.length === 0;
  if (parsed.rows.length === 0) {
    return { ok: true, data: mergeImportResult(null, parsed.invalid, parsed.totalRows, commit ? "rejected" : "preview") };
  }

  try {
    const { result, badTaxCodes } = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const payload = JSON.stringify(toRpcRows(parsed.rows));
      const importRows = async (apply: boolean): Promise<SqlImportResult> => {
        const rows = await tx.execute<{ result: SqlImportResult }>(sql`
          select app.rpc_catalog_import(${payload}::jsonb, ${apply}, ${key}) as result
        `);
        if (!rows[0]?.result) throw new Error("Catalog import RPC returned no row");
        return rows[0].result;
      };
      // The lock is held to commit, so a code checked here cannot be removed before its products exist.
      const coded = parsed.rows.filter((r) => r.tax_code !== null);
      const findTaxCode = coded.length > 0 ? await lockedTaxCodeFinder(tx) : null;
      const unknown = new Set(coded.filter((r) => r.tax_code && findTaxCode?.(r.tax_code) === null).map((r) => r.row));
      // A dry run first tells which of those rows would create a product; nothing is written if any does.
      let out = await importRows(applyRows && unknown.size === 0);
      const badTaxCodes = rejectUnknownTaxCodes(out, unknown);
      if (applyRows && unknown.size > 0 && badTaxCodes === 0) out = await importRows(true);
      if (out.status === "committed") {
        const warehouses = [...new Set(out.rows.map((r) => r.warehouse_code).filter((c): c is string => !!c))];
        // Counts and codes only: no prices, costs or row contents in the action log.
        await logAction(tx, {
          action: AUDIT_ACTIONS.catalogCsvImport,
          entityType: "catalog_import",
          entityId: out.batch_id,
          summary: `CSV import: ${out.summary.create} created, ${out.summary.stock_in} stocked, ${out.summary.noop} unchanged`,
          metadata: {
            batch_id: out.batch_id,
            total_rows: out.summary.total_rows,
            created_count: out.summary.create,
            stocked_count: out.rows.filter((r) => r.stock_qty !== null && r.action !== "error").length,
            noop_count: out.summary.noop,
            bundle_created_count: out.summary.bundle_create,
            bundle_updated_count: out.summary.bundle_update,
            units_in: out.summary.units_in,
            warehouse_codes: warehouses.slice(0, 20),
          },
        });
      }
      return { result: out, badTaxCodes };
    });
    const status = commit && (!applyRows || badTaxCodes > 0) ? "rejected" : result.status;
    if (result.status === "committed") revalidateCatalog();
    return { ok: true, data: mergeImportResult(result, parsed.invalid, parsed.totalRows, status) };
  } catch (err) {
    return catalogFailure(err, commit ? "catalog-import-commit" : "catalog-import-preview");
  }
}

/**
 * Dry run: validates the CSV and classifies every row against the live catalog (create / stock_in /
 * noop / error) without writing anything. FormData: `file` (.csv, max 2 MB, max 500 rows).
 */
export async function previewCatalogImportAction(formData: FormData): Promise<ActionResultWith<CatalogImportResult>> {
  return runCatalogImport(formData, false);
}

/**
 * Commit: same validation, then creates new SKUs and posts stock-ins in one transaction (all rows or
 * none; any row error -> status "rejected", nothing written). FormData: `file`, `idempotencyKey`
 * (one per file selection; a repeat with the same file replays as status "replayed").
 */
export async function commitCatalogImportAction(formData: FormData): Promise<ActionResultWith<CatalogImportResult>> {
  return runCatalogImport(formData, true);
}
