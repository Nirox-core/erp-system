"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { createWarehouseAction } from "@/app/(dashboard)/catalog/actions";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction, toActionFailure } from "@/lib/auth/guards";
import { withTenant } from "@/lib/db";
import type { ActionResult } from "@/lib/db/errors";
import { sniffImage } from "@/lib/storage/image-sniff";
import { removeBrandingObject, uploadBrandingObject } from "@/lib/supabase/storage";

const MAX_LOGO_BYTES = 512 * 1024;

const brandingSchema = z.object({
  name: z.string().trim().min(2).max(120),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  invoiceFooter: z.string().trim().max(1000),
  quoteFooter: z.string().trim().max(1000),
  removeLogo: z.boolean(),
});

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

type LocationInput = {
  code: string;
  name: string;
  type: "warehouse" | "store";
  city?: string;
};

/**
 * Settings "Add location" form. Single write path: delegates to the role-locked
 * createWarehouseAction (same Zod schema, plan-quota trigger, audit row), so the two screens can
 * never diverge on validation or logging.
 */
export async function addLocationAction(input: LocationInput): Promise<ActionResult> {
  const result = await createWarehouseAction({
    code: input.code,
    name: input.name,
    isRetailStore: input.type === "store",
    address: input.city ? { city: input.city } : {},
  });
  if (!result.ok) return result;
  revalidatePath("/settings/billing");
  return { ok: true };
}
