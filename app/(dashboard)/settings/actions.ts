"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction, toActionFailure } from "@/lib/auth/guards";
import { withTenant } from "@/lib/db";
import type { ActionResult } from "@/lib/db/errors";
import { removeBrandingObject, uploadBrandingObject } from "@/lib/supabase/storage";

const MAX_LOGO_BYTES = 512 * 1024;

const brandingSchema = z.object({
  name: z.string().trim().min(2).max(120),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  invoiceFooter: z.string().trim().max(1000),
  quoteFooter: z.string().trim().max(1000),
  removeLogo: z.boolean(),
});

/** Detect the image type from magic bytes; the browser-sent MIME type is not trusted. */
function sniffImage(bytes: Uint8Array): { ext: "png" | "jpg" | "webp"; mime: string } | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: "png", mime: "image/png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

type BrandingRow = {
  name: string;
  accent_color: string | null;
  invoice_footer: string | null;
  quote_footer: string | null;
  logo_path: string | null;
};

export async function updateBrandingAction(formData: FormData): Promise<ActionResult> {
  const guard = await guardTenantAction("settings.manage", "settings.branding");
  if (!guard.ok) return guard.failure;
  const { session } = guard;

  const parsed = brandingSchema.safeParse({
    name: formData.get("name"),
    accentColor: formData.get("accentColor"),
    invoiceFooter: formData.get("invoiceFooter") ?? "",
    quoteFooter: formData.get("quoteFooter") ?? "",
    removeLogo: formData.get("removeLogo") === "on",
  });
  if (!parsed.success) {
    return { ok: false, error: "invalid_input", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  const v = parsed.data;

  // Optional logo: validated and uploaded under the session tenant's prefix before the DB write.
  let newLogoPath: string | null = null;
  const file = formData.get("logo");
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_LOGO_BYTES) {
      return { ok: false, error: "invalid_input", fieldErrors: { logo: ["too_large"] } };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const kind = sniffImage(bytes);
    if (!kind) {
      return { ok: false, error: "invalid_input", fieldErrors: { logo: ["unsupported_type"] } };
    }
    newLogoPath = `${session.tenantId}/logo-${randomUUID()}.${kind.ext}`;
    await uploadBrandingObject(session.tenantId, newLogoPath, bytes, kind.mime);
  }

  let previousLogo: string | null = null;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<BrandingRow>(sql`
        select name, accent_color, invoice_footer, quote_footer, logo_path
        from public.tenants for update
      `);
      const before = rows[0];
      if (!before) throw new Error("Tenant row not visible in verified context");
      previousLogo = before.logo_path;
      const nextLogo = newLogoPath ?? (v.removeLogo ? null : before.logo_path);
      const after: BrandingRow = {
        name: v.name,
        accent_color: v.accentColor.toLowerCase(),
        invoice_footer: v.invoiceFooter || null,
        quote_footer: v.quoteFooter || null,
        logo_path: nextLogo,
      };
      // RLS (tenants_update_own) also requires tenant_admin; tenant id comes from the context.
      const updated = await tx.execute(sql`
        update public.tenants set
          name = ${after.name},
          accent_color = ${after.accent_color},
          invoice_footer = ${after.invoice_footer},
          quote_footer = ${after.quote_footer},
          logo_path = ${after.logo_path}
        where id = app.current_tenant_id()
      `);
      if (updated.count !== 1) throw Object.assign(new Error("Branding update not permitted"), { code: "42501" });
      await logAction(tx, {
        action: AUDIT_ACTIONS.settingsUpdated,
        entityType: "tenant_branding",
        entityId: session.tenantId,
        summary: "Workspace branding updated",
        before: { ...before },
        after: { ...after },
      });
    });
  } catch (err) {
    if (newLogoPath) {
      await removeBrandingObject(session.tenantId, newLogoPath).catch((cleanupErr: unknown) =>
        console.error("[settings] orphaned logo cleanup failed", cleanupErr)
      );
    }
    return toActionFailure(err, "settings-branding");
  }

  const stale = previousLogo as string | null;
  if (stale && stale !== newLogoPath && (newLogoPath || v.removeLogo)) {
    await removeBrandingObject(session.tenantId, stale).catch((cleanupErr: unknown) =>
      console.error("[settings] previous logo cleanup failed", cleanupErr)
    );
  }
  revalidatePath("/", "layout");
  return { ok: true };
}

const locationSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/),
  name: z.string().trim().min(2).max(80),
  type: z.enum(["warehouse", "store"]),
  city: z.string().trim().max(100).optional().or(z.literal("")),
});

export async function addLocationAction(input: z.input<typeof locationSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("locations.manage", "settings.locations");
  if (!guard.ok) return guard.failure;

  const parsed = locationSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "invalid_input", fieldErrors: parsed.error.flatten().fieldErrors };
  }
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      // Plan quota is enforced by the warehouses_plan_quota trigger (SQLSTATE OM011).
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.warehouses (tenant_id, code, name, is_retail_store, address)
        values (
          app.current_tenant_id(), ${v.code}, ${v.name}, ${v.type === "store"},
          ${JSON.stringify(v.city ? { city: v.city } : {})}::jsonb
        )
        returning id
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.locationCreated,
        entityType: "warehouse",
        entityId: rows[0]?.id ?? null,
        summary: `Location added: ${v.code}`,
        after: { code: v.code, name: v.name, type: v.type, city: v.city || null },
      });
    });
  } catch (err) {
    return toActionFailure(err, "settings-location");
  }
  revalidatePath("/settings");
  revalidatePath("/settings/billing");
  return { ok: true };
}
