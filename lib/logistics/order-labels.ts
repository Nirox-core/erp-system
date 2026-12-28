import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { toPdfImage } from "@/lib/documents/pdf-image";
import { downloadProductImage, downloadShippingDocument, orderLabelObjectPath, removeShippingDocuments, uploadShippingDocument } from "@/lib/supabase/storage";

import { cropLabelPdf, inspectLabelPdf, LabelCropError, type CropBox, type LabelPreset } from "./label-crop";
import { renderItemSheet, type ItemSheetInput } from "./item-sheet";
import { labelStatusOf, type LabelStatus } from "./label-status";

export type OrderLabelRow = {
  id: string;
  order_id: string;
  original_path: string;
  cropped_path: string;
  preset: LabelPreset;
  crop_box: CropBox;
  page_count: number;
  file_size_bytes: number;
  source: "manual" | "marketplace";
  printed_at: DbTimestamp | null;
  print_count: number;
  updated_at: DbTimestamp;
};

export type AttachLabelInput = {
  tenantId: string;
  orderId: string;
  bytes: Uint8Array;
  preset: LabelPreset;
  cropBox?: CropBox | null;
  source: "manual" | "marketplace";
  uploadedBy: string | null;
  rememberStore: boolean;
};

function throwNotFound(): never {
  throw Object.assign(new Error("Order not found"), { code: "OM002" });
}

export function storeKeyForOrder(order: { channel: string; channel_connection_id: string | null; manual_store_id: string | null }): string {
  if (order.channel_connection_id) return order.channel_connection_id;
  if (order.manual_store_id) return `store:${order.manual_store_id}`;
  return order.channel || "manual";
}

export function defaultPresetForChannel(channel: string): LabelPreset {
  if (channel === "flipkart" || channel === "meesho" || channel === "amazon") return channel;
  return "custom";
}

async function loadOrderHead(tx: DbTx, orderId: string) {
  const [order] = await tx.execute<{
    id: string;
    channel: string;
    channel_connection_id: string | null;
    manual_store_id: string | null;
    order_number: string | null;
    status: string;
  }>(sql`
    select o.id, o.channel, o.channel_connection_id, o.manual_store_id, o.order_number, o.status
    from public.orders o
    where o.tenant_id = app.current_tenant_id() and o.id = ${orderId}::uuid and o.deleted_at is null`);
  if (!order) throwNotFound();
  return order;
}

export async function loadOrderLabel(tx: DbTx, orderId: string): Promise<OrderLabelRow | null> {
  const [row] = await tx.execute<OrderLabelRow>(sql`
    select id, order_id, original_path, cropped_path, preset, crop_box, page_count, file_size_bytes, source, printed_at, print_count, updated_at
    from public.order_labels
    where tenant_id = app.current_tenant_id() and order_id = ${orderId}::uuid`);
  return row ?? null;
}

export async function loadStoreCropPref(tx: DbTx, storeKey: string): Promise<{ preset: LabelPreset; cropBox: CropBox } | null> {
  const [row] = await tx.execute<{ preset: LabelPreset; crop_box: CropBox }>(sql`
    select preset, crop_box from public.store_label_crop_prefs
    where tenant_id = app.current_tenant_id() and store_key = ${storeKey}`);
  return row ? { preset: row.preset, cropBox: row.crop_box } : null;
}

async function rememberPref(tx: DbTx, storeKey: string, preset: LabelPreset, cropBox: CropBox, userId: string | null): Promise<void> {
  await tx.execute(sql`
    insert into public.store_label_crop_prefs (tenant_id, store_key, preset, crop_box, updated_by)
    values (app.current_tenant_id(), ${storeKey}, ${preset}, ${JSON.stringify(cropBox)}::jsonb, ${userId}::uuid)
    on conflict (tenant_id, store_key) do update
      set preset = excluded.preset, crop_box = excluded.crop_box, updated_by = excluded.updated_by`);
}

/** Remove superseded PDFs only after the surrounding transaction has committed. */
export async function cleanupSupersededLabelObjects(tenantId: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  await removeShippingDocuments(tenantId, [...paths]).catch((cleanup) => {
    console.error("[order-labels] superseded object cleanup failed", cleanup);
  });
}

/**
 * Shared crop + storage + upsert + alert path. Marketplace sync (`runMarketplaceLabel`) can call this later
 * with `source: "marketplace"` once the worker has a tenant-scoped write path.
 * Callers must pass `supersededPaths` to `cleanupSupersededLabelObjects` after the transaction commits.
 */
export async function attachOrderLabelBytes(
  tx: DbTx,
  input: AttachLabelInput
): Promise<{ labelId: string; cropBox: CropBox; status: LabelStatus; supersededPaths: string[] }> {
  await inspectLabelPdf(input.bytes);
  const cropped = await cropLabelPdf(input.bytes, input.preset, input.cropBox);
  const order = await loadOrderHead(tx, input.orderId);
  const previous = await loadOrderLabel(tx, input.orderId);
  const originalPath = orderLabelObjectPath(input.tenantId, input.orderId, "original", randomUUID());
  const croppedPath = orderLabelObjectPath(input.tenantId, input.orderId, "cropped", randomUUID());
  await uploadShippingDocument(input.tenantId, originalPath, input.bytes);
  try {
    await uploadShippingDocument(input.tenantId, croppedPath, cropped.pdf);
  } catch (err) {
    await removeShippingDocuments(input.tenantId, [originalPath]).catch((cleanup) => {
      console.error("[order-labels] original cleanup after crop upload failed", cleanup);
    });
    throw err;
  }

  try {
    const [saved] = await tx.execute<{ id: string }>(sql`
      insert into public.order_labels (
        tenant_id, order_id, original_path, cropped_path, preset, crop_box, page_count, file_size_bytes, source, uploaded_by, uploaded_at
      ) values (
        app.current_tenant_id(), ${input.orderId}::uuid, ${originalPath}, ${croppedPath}, ${input.preset},
        ${JSON.stringify(cropped.cropBox)}::jsonb, ${cropped.pageCount}, ${input.bytes.length}, ${input.source},
        ${input.uploadedBy}::uuid, now()
      )
      on conflict (tenant_id, order_id) do update set
        original_path = excluded.original_path,
        cropped_path = excluded.cropped_path,
        preset = excluded.preset,
        crop_box = excluded.crop_box,
        page_count = excluded.page_count,
        file_size_bytes = excluded.file_size_bytes,
        source = excluded.source,
        uploaded_by = excluded.uploaded_by,
        uploaded_at = now(),
        printed_at = null,
        printed_by = null,
        print_count = 0
      returning id`);
    if (!saved) throw new Error("order label upsert returned no row");
    if (input.rememberStore) {
      await rememberPref(tx, storeKeyForOrder(order), input.preset, cropped.cropBox, input.uploadedBy);
    }
    await tx.execute(sql`select app.rpc_order_label_ready(${input.orderId}::uuid)`);
    await logAction(tx, {
      action: previous ? AUDIT_ACTIONS.orderLabelReplaced : AUDIT_ACTIONS.orderLabelUploaded,
      entityType: "order",
      entityId: input.orderId,
      summary: previous ? `Shipping label replaced on order ${order.order_number ?? input.orderId}` : `Shipping label uploaded for order ${order.order_number ?? input.orderId}`,
      metadata: { preset: input.preset, source: input.source, page_count: cropped.pageCount, bytes: input.bytes.length },
    });
    const supersededPaths = previous
      ? [previous.original_path, previous.cropped_path].filter((p) => p !== originalPath && p !== croppedPath)
      : [];
    return { labelId: saved.id, cropBox: cropped.cropBox, status: "ready", supersededPaths };
  } catch (err) {
    await removeShippingDocuments(input.tenantId, [originalPath, croppedPath]).catch((cleanup) => {
      console.error("[order-labels] upload rollback cleanup failed", cleanup);
    });
    throw err;
  }
}

export async function recropOrderLabel(
  tx: DbTx,
  input: { tenantId: string; orderId: string; preset: LabelPreset; cropBox?: CropBox | null; rememberStore: boolean; userId: string | null }
): Promise<{ cropBox: CropBox; supersededPaths: string[] }> {
  const current = await loadOrderLabel(tx, input.orderId);
  if (!current) throwNotFound();
  const original = await downloadShippingDocument(input.tenantId, current.original_path);
  if (!original) throw new LabelCropError("corrupted", "Stored original PDF could not be read");
  const cropped = await cropLabelPdf(original, input.preset, input.cropBox);
  const croppedPath = orderLabelObjectPath(input.tenantId, input.orderId, "cropped", randomUUID());
  await uploadShippingDocument(input.tenantId, croppedPath, cropped.pdf);
  try {
    await tx.execute(sql`
      update public.order_labels
      set cropped_path = ${croppedPath}, preset = ${input.preset}, crop_box = ${JSON.stringify(cropped.cropBox)}::jsonb,
          printed_at = null, printed_by = null, print_count = 0
      where tenant_id = app.current_tenant_id() and order_id = ${input.orderId}::uuid`);
    const order = await loadOrderHead(tx, input.orderId);
    if (input.rememberStore) await rememberPref(tx, storeKeyForOrder(order), input.preset, cropped.cropBox, input.userId);
    await logAction(tx, {
      action: AUDIT_ACTIONS.orderLabelRecropped,
      entityType: "order",
      entityId: input.orderId,
      summary: `Shipping label recropped for order ${order.order_number ?? input.orderId}`,
      metadata: { preset: input.preset },
    });
    return { cropBox: cropped.cropBox, supersededPaths: current.cropped_path === croppedPath ? [] : [current.cropped_path] };
  } catch (err) {
    await removeShippingDocuments(input.tenantId, [croppedPath]).catch((cleanup) => {
      console.error("[order-labels] recrop rollback cleanup failed", cleanup);
    });
    throw err;
  }
}

export async function markLabelsPrinted(tx: DbTx, orderIds: readonly string[], userId: string | null): Promise<void> {
  if (orderIds.length === 0) return;
  await tx.execute(sql`
    update public.order_labels
    set printed_at = now(), printed_by = ${userId}::uuid, print_count = print_count + 1
    where tenant_id = app.current_tenant_id()
      and order_id in (select x::uuid from jsonb_array_elements_text(${JSON.stringify(orderIds)}::jsonb) x)`);
}

export async function renderOrderItemSheet(tx: DbTx, tenantId: string, orderId: string, batchPosition: string | null): Promise<Uint8Array> {
  const input = await loadItemSheetInput(tx, tenantId, orderId, batchPosition);
  return renderItemSheet(input);
}

export async function loadItemSheetInput(tx: DbTx, tenantId: string, orderId: string, batchPosition: string | null): Promise<ItemSheetInput> {
  const [order] = await tx.execute<{
    number: string;
    channel: string;
    store_name: string | null;
    sla_due_at: DbTimestamp | null;
    warehouse_id: string | null;
  }>(sql`
    select coalesce(o.order_number, o.external_order_id, o.store_order_ref, o.id::text) as number,
           o.channel, ms.name as store_name, o.sla_due_at, o.warehouse_id
    from public.orders o
    left join public.manual_stores ms on ms.tenant_id = o.tenant_id and ms.id = o.manual_store_id
    where o.tenant_id = app.current_tenant_id() and o.id = ${orderId}::uuid and o.deleted_at is null`);
  if (!order) throwNotFound();
  const lines = await tx.execute<{
    product_id: string;
    sku: string;
    name: string;
    quantity: string;
    bin_code: string | null;
    image_path: string | null;
  }>(sql`
    select r.product_id, p.sku, p.name, sum(r.quantity)::text as quantity, min(b.code) as bin_code,
           (select i.storage_path from public.product_images i
             where i.tenant_id = p.tenant_id and i.product_id = p.id order by i.sort_order, i.id limit 1) as image_path
    from app.order_pack_requirements(app.current_tenant_id(), ${orderId}::uuid) r
    join public.products p on p.tenant_id = app.current_tenant_id() and p.id = r.product_id
    left join public.warehouse_product_settings ps
      on ps.tenant_id = p.tenant_id and ps.warehouse_id = ${order.warehouse_id}::uuid and ps.product_id = r.product_id
    left join public.warehouse_bins b on b.tenant_id = ps.tenant_id and b.id = ps.bin_id
    group by r.product_id, p.sku, p.name, p.tenant_id, p.id
    order by p.sku`);
  const associated = await tx.execute<{ sku: string; name: string; quantity: string }>(sql`
    select p.sku, p.name, sum(a.quantity_needed)::text as quantity
    from public.order_associated_items a
    join public.products p on p.tenant_id = a.tenant_id and p.id = a.product_id
    where a.tenant_id = app.current_tenant_id() and a.order_id = ${orderId}::uuid
    group by p.sku, p.name order by p.sku`);
  const sheetLines = [];
  for (const line of lines) {
    let thumbnail = null;
    if (line.image_path) {
      const bytes = await downloadProductImage(tenantId, line.image_path);
      thumbnail = bytes ? toPdfImage(bytes) : null;
    }
    sheetLines.push({ sku: line.sku, name: line.name, quantity: line.quantity, binCode: line.bin_code, thumbnail });
  }
  return {
    orderNumber: order.number,
    storeName: order.store_name ?? order.channel,
    dispatchBy: order.sla_due_at ? toIso(order.sla_due_at).slice(0, 10) : null,
    batchPosition,
    lines: sheetLines,
    associated: associated.map((a) => ({ sku: a.sku, name: a.name, quantity: a.quantity })),
  };
}

export { labelStatusOf };
