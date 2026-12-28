import "server-only";

import { sql } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import { withTenant } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { signProductImageUrls } from "@/lib/supabase/storage";
import { isMembershipRole } from "@/types";

import { labelStatusOf, type LabelStatus } from "./label-status";

export type PackingQueueItem = {
  orderId: string;
  orderNumber: string;
  channel: string;
  storeName: string;
  dispatchBy: string | null;
  labelStatus: LabelStatus;
  items: { sku: string; name: string; quantity: string; binCode: string | null; thumbnailUrl: string | null }[];
  associated: { sku: string; name: string; quantity: string }[];
};

/**
 * Confirmed orders waiting to pack, earliest dispatch deadline first.
 * Cost-blind: no money column is selected. Permission: logistics.dispatch.
 */
export async function listPackingQueue(limit = 50): Promise<PackingQueueItem[]> {
  return withTenant(async (tx) => {
    const [roleRow] = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
    if (!isMembershipRole(roleRow?.role) || !can(roleRow.role, "logistics.dispatch")) {
      throw Object.assign(new Error("forbidden"), { code: "42501" });
    }
    const cap = Math.min(Math.max(limit, 1), 100);
    const orders = await tx.execute<{
      id: string;
      number: string;
      channel: string;
      store_name: string | null;
      sla_due_at: DbTimestamp | null;
      printed_at: DbTimestamp | null;
      has_label: boolean;
      warehouse_id: string | null;
    }>(sql`
      select o.id,
             coalesce(o.order_number, o.external_order_id, o.store_order_ref, o.id::text) as number,
             o.channel, ms.name as store_name, o.sla_due_at, o.warehouse_id,
             l.printed_at, (l.id is not null) as has_label
      from public.orders o
      left join public.manual_stores ms on ms.tenant_id = o.tenant_id and ms.id = o.manual_store_id
      left join public.order_labels l on l.tenant_id = o.tenant_id and l.order_id = o.id
      where o.tenant_id = app.current_tenant_id()
        and o.deleted_at is null
        and o.status = 'confirmed'
      order by o.sla_due_at asc nulls last, o.id
      limit ${cap}`);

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
    return out;
  });
}
