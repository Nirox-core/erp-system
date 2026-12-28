"use server";

import { revalidatePath } from "next/cache";

import { guardTenantAction } from "@/lib/auth/guards";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant } from "@/lib/db";
import type { ActionResultWith } from "@/lib/db/errors";
import { logisticsFailure } from "@/lib/logistics/action-helpers";
import { inspectLabelPdf, isLabelPreset, LabelCropError, type CropBox, type LabelPreset } from "@/lib/logistics/label-crop";
import { cropBoxSchema, recropLabelSchema } from "@/lib/logistics/label-schemas";
import {
  attachOrderLabelBytes,
  cleanupSupersededLabelObjects,
  defaultPresetForChannel,
  loadStoreCropPref,
  recropOrderLabel,
  storeKeyForOrder,
} from "@/lib/logistics/order-labels";
import { sql } from "drizzle-orm";

const DISPATCHERS = ["tenant_admin", "operations_manager", "warehouse_staff"] as const;

function cropFailure(err: unknown): ActionResultWith<never> | null {
  if (err instanceof LabelCropError) return { ok: false, error: "invalid_input", detail: err.code };
  return null;
}

async function readPdf(formData: FormData): Promise<{ bytes: Uint8Array } | ActionResultWith<never>> {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "invalid_input", detail: "empty", fieldErrors: { file: ["required"] } };
  if (file.size > 4 * 1024 * 1024) return { ok: false, error: "invalid_input", detail: "too_large", fieldErrors: { file: ["too_large"] } };
  return { bytes: new Uint8Array(await file.arrayBuffer()) };
}

/** Upload or replace a marketplace / manual shipping-label PDF. FormData: file, orderId, preset?, cropBox?, rememberStore? */
export async function uploadOrderLabelAction(formData: FormData): Promise<ActionResultWith<{ cropBox: CropBox; status: "ready" }>> {
  const guard = await guardTenantAction("logistics.dispatch", "order.label.upload");
  if (!guard.ok) return guard.failure;
  const orderId = recropLabelSchema.shape.orderId.safeParse(formData.get("orderId"));
  if (!orderId.success) return invalidInput(orderId.error);
  const pdf = await readPdf(formData);
  if ("ok" in pdf) return pdf;
  const presetRaw = formData.get("preset");
  const rememberStore = formData.get("rememberStore") !== "0";
  let cropBox: CropBox | undefined;
  const cropRaw = formData.get("cropBox");
  if (typeof cropRaw === "string" && cropRaw.length > 0) {
    try {
      const parsed = cropBoxSchema.safeParse(JSON.parse(cropRaw) as unknown);
      if (!parsed.success) return { ok: false, error: "invalid_input", detail: "crop_out_of_bounds" };
      cropBox = parsed.data;
    } catch {
      return { ok: false, error: "invalid_input", detail: "crop_out_of_bounds" };
    }
  }
  try {
    await inspectLabelPdf(pdf.bytes);
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, DISPATCHERS);
      const [order] = await tx.execute<{ channel: string; channel_connection_id: string | null; manual_store_id: string | null }>(sql`
        select channel, channel_connection_id, manual_store_id from public.orders
        where tenant_id = app.current_tenant_id() and id = ${orderId.data}::uuid and deleted_at is null`);
      if (!order) throw Object.assign(new Error("Order not found"), { code: "OM002" });
      const pref = await loadStoreCropPref(tx, storeKeyForOrder(order));
      const preset: LabelPreset = isLabelPreset(presetRaw) ? presetRaw : (pref?.preset ?? defaultPresetForChannel(order.channel));
      return attachOrderLabelBytes(tx, {
        tenantId: guard.session.tenantId,
        orderId: orderId.data,
        bytes: pdf.bytes,
        preset,
        cropBox: cropBox ?? pref?.cropBox ?? null,
        source: "manual",
        uploadedBy: guard.session.userId,
        rememberStore,
      });
    });
    await cleanupSupersededLabelObjects(guard.session.tenantId, data.supersededPaths);
    revalidatePath("/orders");
    revalidatePath("/logistics/packing");
    return { ok: true, data: { cropBox: data.cropBox, status: "ready" } };
  } catch (err) {
    return cropFailure(err) ?? logisticsFailure(err, "order-label-upload");
  }
}

/** Recrop from the stored original PDF. No re-upload. */
export async function recropOrderLabelAction(input: unknown): Promise<ActionResultWith<{ cropBox: CropBox }>> {
  const guard = await guardTenantAction("logistics.dispatch", "order.label.recrop");
  if (!guard.ok) return guard.failure;
  const parsed = recropLabelSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, DISPATCHERS);
      return recropOrderLabel(tx, {
        tenantId: guard.session.tenantId,
        orderId: parsed.data.orderId,
        preset: parsed.data.preset,
        cropBox: parsed.data.cropBox ?? null,
        rememberStore: parsed.data.rememberStore !== false,
        userId: guard.session.userId,
      });
    });
    await cleanupSupersededLabelObjects(guard.session.tenantId, data.supersededPaths);
    revalidatePath("/orders");
    revalidatePath("/logistics/packing");
    return { ok: true, data: { cropBox: data.cropBox } };
  } catch (err) {
    return cropFailure(err) ?? logisticsFailure(err, "order-label-recrop");
  }
}
