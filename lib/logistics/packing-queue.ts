import "server-only";

import { sql } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import { withTenant } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { signProductImageUrls } from "@/lib/supabase/storage";
import { isMembershipRole } from "@/types";

import type { CropBox } from "./label-crop";
import { isLabelPreset } from "./label-crop";
import { labelStatusOf } from "./label-status";
import { PACKING_QUEUE_PAGE_SIZE, packingQueueSearch, type PackingQueueItem, type PackingQueuePage } from "./packing-queue-dto";

export type { PackingQueueItem, PackingQueuePage };

function asCropBox(value: unknown): CropBox | null {
  if (!value || typeof value !== "object") return null;
  const box = value as Record<string, unknown>;
  const pageIndex = Number(box.pageIndex);
  const x = Number(box.x);
  const y = Number(box.y);
  const width = Number(box.width);
  const height = Number(box.height);
  if (![pageIndex, x, y, width, height].every((n) => Number.isFinite(n))) return null;
  return { pageIndex, x, y, width, height };
}

/**
 * Confirmed orders waiting to pack, earliest dispatch deadline first.
 * Cost-blind: no money column is selected. Permission: logistics.dispatch.
 * Pages of 50 so a busy warehouse can still find a later order by number or SKU.
 */
export async function listPackingQueue(input: { q?: string; page?: number } = {}): Promise<PackingQueuePage> {
  return withTenant(async (tx) => {
    const [roleRow] = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
    if (!isMembershipRole(roleRow?.role) || !can(roleRow.role, "logistics.dispatch")) {
      throw Object.assign(new Error("forbidden"), { code: "42501" });
    }
    const { q, like } = packingQueueSearch(input.q);
    const pageSize = PACKING_QUEUE_PAGE_SIZE;
    const search = like
      ? sql`and (
          coalesce(o.order_number, '') ilike ${like}
          or coalesce(o.external_order_id, '') ilike ${like}
          or coalesce(o.store_order_ref, '') ilike ${like}
          or exists (
            select 1 from public.order_items i
            where i.tenant_id = o.tenant_id and i.order_id = o.id
              and (coalesce(i.sku, '') ilike ${like} or coalesce(i.external_sku, '') ilike ${like} or i.name ilike ${like})
          )
        )`
      : sql``;
    const [countRow] = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n
      from public.orders o
      where o.tenant_id = app.current_tenant_id()
        and o.deleted_at is null
        and o.status = 'confirmed'
        ${search}`);
    const total = countRow?.n ?? 0;
    const lastPage = Math.max(1, Math.ceil(total / pageSize) || 1);
    const requested = Number.isFinite(input.page) ? Math.floor(input.page as number) : 1;
    const page = Math.min(Math.max(requested, 1), lastPage);
    const offset = (page - 1) * pageSize;
    const orders = await tx.execute<{
      id: string;
      number: string;
      channel: string;
      store_name: string | null;
      sla_due_at: DbTimestamp | null;
      printed_at: DbTimestamp | null;
      has_label: boolean;
      warehouse_id: string | null;
      preset: string | null;
      crop_box: unknown;
      print_count: number | null;
    }>(sql`
      select o.id,
             coalesce(o.order_number, o.external_order_id, o.store_order_ref, o.id::text) as number,
             o.channel, ms.name as store_name, o.sla_due_at, o.warehouse_id,
             l.printed_at, (l.id is not null) as has_label, l.preset, l.crop_box, l.print_count
      from public.orders o
      left join public.manual_stores ms on ms.tenant_id = o.tenant_id and ms.id = o.manual_store_id
      left join public.order_labels l on l.tenant_id = o.tenant_id and l.order_id = o.id
      where o.tenant_id = app.current_tenant_id()
        and o.deleted_at is null
        and o.status = 'confirmed'
        ${search}
      order by o.sla_due_at asc nulls last, o.id
      limit ${pageSize} offset ${offset}`);

    const out: PackingQueueItem[] = [];
    const imagePaths: string[] = [];
    const pending: { item: PackingQueueItem; paths: (string | null)[] }[] = [];

    for (const order of orders) {
      const lines = await tx.execute<{ sku: string; name: string; quantity: string; bin_code: string | null; image_path: string | null }>(sql`
        select p.sku, p.name, sum(r.quantity)::text as quantity, min(b.code) as bin_code,
               (select i.storage_path from public.product_images i
                 where i.tenant_id = p.tenant_id and i.product_id = p.id order by i.sort_order, i.id limit 1) as image_path
        from app.order_pack_requirements(app.current_tenant_id(), ${order.id}::uuid) r
        join public.products p on p.tenant_id = app.current_tenant_id() and p.id = r.product_id
        left join public.warehouse_product_settings ps
          on ps.tenant_id = p.tenant_id and ps.warehouse_id = ${order.warehouse_id}::uuid and ps.product_id = r.product_id
        left join public.warehouse_bins b on b.tenant_id = ps.tenant_id and b.id = ps.bin_id
        group by p.sku, p.name, p.tenant_id, p.id
        order by p.sku`);
      const associated = await tx.execute<{ sku: string; name: string; quantity: string }>(sql`
        select p.sku, p.name, sum(a.quantity_needed)::text as quantity
        from public.order_associated_items a
        join public.products p on p.tenant_id = a.tenant_id and p.id = a.product_id
        where a.tenant_id = app.current_tenant_id() and a.order_id = ${order.id}::uuid
        group by p.sku, p.name order by p.sku`);
      const item: PackingQueueItem = {
        orderId: order.id,
        orderNumber: order.number,
        channel: order.channel,
        storeName: order.store_name ?? order.channel,
        dispatchBy: order.sla_due_at ? toIso(order.sla_due_at) : null,
        labelStatus: order.has_label ? labelStatusOf({ printed_at: order.printed_at }) : "missing",
        labelPreset: order.has_label && isLabelPreset(order.preset) ? order.preset : null,
        cropBox: order.has_label ? asCropBox(order.crop_box) : null,
        printCount: order.print_count ?? 0,
        printedAt: order.printed_at ? toIso(order.printed_at) : null,
        items: lines.map((line) => ({ sku: line.sku, name: line.name, quantity: line.quantity, binCode: line.bin_code, thumbnailUrl: null })),
        associated: associated.map((a) => ({ sku: a.sku, name: a.name, quantity: a.quantity })),
      };
      const paths = lines.map((line) => line.image_path);
      for (const path of paths) if (path) imagePaths.push(path);
      pending.push({ item, paths });
      out.push(item);
    }

    const tenant = (await tx.execute<{ id: string }>(sql`select app.current_tenant_id()::text as id`))[0]?.id;
    if (tenant && imagePaths.length > 0) {
      const signed = await signProductImageUrls(tenant, imagePaths);
      for (const row of pending) {
        row.item.items.forEach((line, i) => {
          const path = row.paths[i];
          line.thumbnailUrl = path ? (signed.get(path) ?? null) : null;
        });
      }
    }
    return { items: out, total, page, pageSize, q };
  });
}
