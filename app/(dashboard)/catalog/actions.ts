"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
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
  productCreateSchema,
  productDeleteSchema,
  productImageOrderSchema,
  productImageRemoveSchema,
  productUpdateSchema,
  warehouseCreateSchema,
  warehouseUpdateSchema,
} from "@/lib/catalog/schemas";
import { CatalogForbiddenError, findProductByCode, listProducts, listStockLevels } from "@/lib/catalog/queries";
import type { ProductDTO } from "@/lib/catalog/dto";
import { toCm, toKg } from "@/lib/catalog/units";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { sniffImage } from "@/lib/storage/image-sniff";
import { removeProductImageObjects, uploadProductImageObject } from "@/lib/supabase/storage";

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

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
};

type ProductFieldsInput = z.infer<typeof productUpdateSchema>;

/** Validated input -> DB columns (weights / dimensions converted to canonical kg / cm). */
function toColumns(v: Omit<ProductFieldsInput, "productId" | "expectedUpdatedAt">): ProductColumns {
  return {
    sku: v.sku,
    name: v.name,
    description: v.description,
    brand: v.brand,
    category: v.category,
    barcode: v.barcode,
    barcode_type: v.barcode ? v.barcodeType : null,
    uom: v.uom,
    cost_price: v.costPrice,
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
  "sku", "name", "description", "brand", "category", "barcode", "barcode_type", "uom", "cost_price",
  "mrp", "selling_price", "weight_kg", "length_cm", "width_cm", "height_cm", "hsn_sac", "tax_code",
  "tax_profile_id", "reorder_point", "variant_of", "variant_attributes", "track_inventory",
] as const satisfies readonly (keyof ProductColumns)[];

/** Audit snapshot with an explicit column list (lock metadata like updated_at is excluded). */
function pickColumns(row: ProductColumns): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of COLUMN_KEYS) out[key] = row[key];
  return out;
}

// cost_price is not column-readable by app_runtime (Phase 5A boundary); catalog writers read it
// through app.product_costs(), which answers only tenant_admin / operations_manager.
const PRODUCT_COLUMNS_SQL = sql`
  sku, name, description, brand, category, barcode, barcode_type, uom,
  (select pc.cost_price::text from app.product_costs(array[id]) pc) as cost_price,
  mrp::text as mrp, selling_price::text as selling_price,
  weight_kg::text as weight_kg, length_cm::text as length_cm, width_cm::text as width_cm,
  height_cm::text as height_cm, hsn_sac, tax_code, tax_profile_id, reorder_point, variant_of,
  variant_attributes, track_inventory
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
      // Tenant from the verified context; validate + SKU-quota triggers run before RLS checks.
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.products (
          tenant_id, sku, name, description, brand, category, barcode, barcode_type, uom,
          cost_price, mrp, selling_price, weight_kg, length_cm, width_cm, height_cm,
          hsn_sac, tax_code, tax_profile_id, reorder_point, variant_of, variant_attributes,
          is_bundle, track_inventory
        ) values (
          app.current_tenant_id(), ${c.sku}, ${c.name}, ${c.description}, ${c.brand}, ${c.category},
          ${c.barcode}, ${c.barcode_type}, ${c.uom},
          ${c.cost_price}::numeric, ${c.mrp}::numeric, ${c.selling_price}::numeric,
          ${c.weight_kg}::numeric, ${c.length_cm}::numeric, ${c.width_cm}::numeric, ${c.height_cm}::numeric,
          ${c.hsn_sac}, ${c.tax_code}, ${c.tax_profile_id}::uuid, ${c.reorder_point}, ${c.variant_of}::uuid,
          ${JSON.stringify(c.variant_attributes)}::jsonb, ${v.isBundle}, ${c.track_inventory}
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
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogProductCreated,
        entityType: "product",
        entityId: id,
        summary: `Product created: ${c.sku}`,
        after: { ...c, is_bundle: v.isBundle, bundle_items: v.bundleItems },
      });
      return id;
    });
  } catch (err) {
    return catalogFailure(err, "catalog-product-create");
  }
  revalidateCatalog();
  return { ok: true, data: { productId } };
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
): Promise<ActionResultWith<{ productId: string }>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.product.update");
  if (!guard.ok) return guard.failure;
  const parsed = productUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const c = toColumns(v);

  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const before = await lockLiveProduct(tx, v.productId);
      if (!before) throwNotFound();
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      await tx.execute(sql`
        update public.products set
          sku = ${c.sku}, name = ${c.name}, description = ${c.description}, brand = ${c.brand},
          category = ${c.category}, barcode = ${c.barcode}, barcode_type = ${c.barcode_type}, uom = ${c.uom},
          cost_price = ${c.cost_price}::numeric, mrp = ${c.mrp}::numeric, selling_price = ${c.selling_price}::numeric,
          weight_kg = ${c.weight_kg}::numeric, length_cm = ${c.length_cm}::numeric,
          width_cm = ${c.width_cm}::numeric, height_cm = ${c.height_cm}::numeric,
          hsn_sac = ${c.hsn_sac}, tax_code = ${c.tax_code}, tax_profile_id = ${c.tax_profile_id}::uuid,
          reorder_point = ${c.reorder_point}, variant_of = ${c.variant_of}::uuid,
          variant_attributes = ${JSON.stringify(c.variant_attributes)}::jsonb,
          track_inventory = ${c.track_inventory}
        where id = ${v.productId}::uuid and deleted_at is null
      `);
      const after = await tx.execute<ProductColumns>(sql`
        select ${PRODUCT_COLUMNS_SQL} from public.products where id = ${v.productId}::uuid
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogProductUpdated,
        entityType: "product",
        entityId: v.productId,
        summary: `Product updated: ${c.sku}`,
        before: pickColumns(before),
        after: pickColumns(after[0] ?? c),
      });
    });
  } catch (err) {
    return catalogFailure(err, "catalog-product-update");
  }
  revalidateCatalog();
  return { ok: true, data: { productId: v.productId } };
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
      const before = await tx.execute<{ component_product_id: string; quantity: string }>(sql`
        select component_product_id, quantity::text as quantity from public.product_bundle_items
        where bundle_product_id = ${v.bundleProductId}::uuid order by component_product_id
      `);
      await tx.execute(sql`
        delete from public.product_bundle_items where bundle_product_id = ${v.bundleProductId}::uuid
      `);
      for (const item of v.items) {
        await tx.execute(sql`
          insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
          values (app.current_tenant_id(), ${v.bundleProductId}::uuid, ${item.componentProductId}::uuid,
                  ${item.quantity}::numeric)
        `);
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogBundleUpdated,
        entityType: "product",
        entityId: v.bundleProductId,
        summary: `Bundle components updated: ${bundle.sku}`,
        before: { components: before.map((r) => ({ product_id: r.component_product_id, quantity: r.quantity })) },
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
export async function uploadProductImageAction(formData: FormData): Promise<ActionResultWith<{ imageId: string }>> {
  const guard = await guardTenantAction("catalog.manage", "catalog.image.upload");
  if (!guard.ok) return guard.failure;
  const { session } = guard;

  const productId = z.string().uuid().safeParse(formData.get("productId"));
  if (!productId.success) return invalidInput(productId.error);
  const file = formData.get("image");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: "invalid_input", fieldErrors: { image: ["required"] } };
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return { ok: false, error: "invalid_input", fieldErrors: { image: ["too_large"] } };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniffImage(bytes);
  if (!kind) return { ok: false, error: "invalid_input", fieldErrors: { image: ["unsupported_type"] } };

  // Path is built from the verified session tenant + validated product id, never from input names.
  const path = `${session.tenantId}/products/${productId.data}/${randomUUID()}.${kind.ext}`;
  await uploadProductImageObject(session.tenantId, productId.data, path, bytes, kind.mime);

  let imageId: string;
  try {
    imageId = await withTenant(async (tx) => {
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
      await logAction(tx, {
        action: AUDIT_ACTIONS.catalogImageAdded,
        entityType: "product",
        entityId: productId.data,
        summary: `Image added to ${product.sku}`,
        metadata: { image_id: id, content_type: kind.mime, byte_size: bytes.byteLength },
      });
      return id;
    });
  } catch (err) {
    await removeProductImageObjects(session.tenantId, [path]).catch((cleanupErr: unknown) =>
      console.error("[catalog] orphaned product image cleanup failed", cleanupErr)
    );
    return catalogFailure(err, "catalog-image-upload");
  }
  revalidateCatalog();
  return { ok: true, data: { imageId } };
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
};

const productSearchSchema = z.object({
  q: z.string().trim().min(1).max(80),
  warehouseId: z.preprocess(
    (value) => (value === "" || value === undefined ? undefined : value),
    z.string().uuid().optional()
  ),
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
  };
}

async function availabilityFor(
  warehouseId: string | undefined,
  q: string,
  productIds: string[]
): Promise<Map<string, string>> {
  if (!warehouseId || productIds.length === 0) return new Map();
  const levels = await listStockLevels({ q, warehouseId, page: 1, pageSize: 50 });
  const wanted = new Set(productIds);
  const map = new Map<string, string>();
  for (const row of levels.rows) {
    if (wanted.has(row.productId)) map.set(row.productId, row.available);
  }
  return map;
}

/** Server-side SKU / name search for comboboxes. Cost and margin are never returned. */
export async function searchProductsAction(
  input: z.input<typeof productSearchSchema>
): Promise<ActionResultWith<ProductSearchHit[]>> {
  const guard = await guardTenantAction("catalog.view", "catalog.search");
  if (!guard.ok) return guard.failure;
  const parsed = productSearchSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const list = await listProducts({ q: parsed.data.q, page: 1, pageSize: 20 });
    const stock = await availabilityFor(
      parsed.data.warehouseId,
      parsed.data.q,
      list.rows.map((row) => row.id)
    );
    return {
      ok: true,
      data: list.rows.map((row) => toSearchHit(row, list.meta.currency, stock.get(row.id))),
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
    z.string().uuid().optional()
  ),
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
    const product = await findProductByCode(parsed.data.code);
    if (!product) return { ok: true, data: null };
    const stock = await availabilityFor(parsed.data.warehouseId, product.sku, [product.id]);
    const meta = await listProducts({ q: product.sku, page: 1, pageSize: 1 });
    return { ok: true, data: toSearchHit(product, meta.meta.currency, stock.get(product.id)) };
  } catch (err) {
    if (err instanceof CatalogForbiddenError) return { ok: false, error: "forbidden" };
    console.error("[catalog-lookup] lookup failed", err);
    throw err;
  }
}
