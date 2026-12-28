import "server-only";

import { sql } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import { withTenant, type DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { isMembershipRole } from "@/types";

import type { CropBox } from "./label-crop";
import { isLabelPreset } from "./label-crop";
import type { OrderLabelView, StoreCropPrefView } from "./label-dto";
import { labelStatusOf } from "./label-status";

export type { OrderLabelView, StoreCropPrefView };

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

/** Label metadata for dispatch roles. Storage paths never leave the server. */
export async function loadOrderLabelView(tx: DbTx, orderId: string): Promise<OrderLabelView> {
  const [row] = await tx.execute<{
    preset: string;
    crop_box: unknown;
    printed_at: DbTimestamp | null;
    print_count: number;
  }>(sql`
    select preset, crop_box, printed_at, print_count
    from public.order_labels
    where tenant_id = app.current_tenant_id() and order_id = ${orderId}::uuid`);
  if (!row) return { status: "missing", preset: null, cropBox: null, printCount: 0, printedAt: null };
  return {
    status: labelStatusOf({ printed_at: row.printed_at }),
    preset: isLabelPreset(row.preset) ? row.preset : "custom",
    cropBox: asCropBox(row.crop_box),
    printCount: row.print_count,
    printedAt: row.printed_at ? toIso(row.printed_at) : null,
  };
}

export async function listStoreCropPrefs(): Promise<StoreCropPrefView[]> {
  return withTenant(async (tx) => {
    const [roleRow] = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
    if (!isMembershipRole(roleRow?.role) || !can(roleRow.role, "logistics.dispatch")) {
      throw Object.assign(new Error("forbidden"), { code: "42501" });
    }
    const rows = await tx.execute<{ store_key: string; preset: string; crop_box: unknown }>(sql`
      select store_key, preset, crop_box from public.store_label_crop_prefs
      where tenant_id = app.current_tenant_id()`);
    return rows.flatMap((row) => {
      const cropBox = asCropBox(row.crop_box);
      if (!cropBox || !isLabelPreset(row.preset)) return [];
      return [{ storeKey: row.store_key, preset: row.preset, cropBox }];
    });
  });
}
