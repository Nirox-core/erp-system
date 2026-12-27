"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import type { z } from "zod";

import { createWarehouseAction } from "@/app/(dashboard)/catalog/actions";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction, toActionFailure } from "@/lib/auth/guards";
import { assertFresh, CATALOG_WRITERS, catalogFailure, invalidInput, requireRoleLocked, StaleRecordError } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionFailure, ActionResult, ActionResultWith } from "@/lib/db/errors";
import {
  businessProfileUpdateSchema,
  myProfileUpdateSchema,
  type BusinessProfileUpdateInput,
  type MyProfileUpdateInput,
} from "@/lib/tenant/business-profile";
import { lockTaxCodes } from "@/lib/tax/codes";
import { normalizeTaxCode, regimeUsesTaxCodes } from "@/lib/tax/engine";
import { mergeRateCategories, readTaxRates, removedTaxCodes, taxRateFieldErrors, taxRatesUpdateSchema, type TaxRatesUpdateInput } from "@/lib/tax/rates";
import { loadDefaultTransport } from "@/lib/tax/transport";
import { transportServiceCreateSchema, transportSettingsSchema } from "@/lib/tax/transport-schemas";
import { validateTaxRegistration } from "@/lib/tenant/tax-registration";
import { brandingSchema } from "@/lib/tenant/workspace-schemas";
import { sniffImage } from "@/lib/storage/image-sniff";
import { removeBrandingObject, uploadBrandingObject } from "@/lib/supabase/storage";

const MAX_LOGO_BYTES = 512 * 1024;

// Name and invoice footer are owned by the Business Profile form (single writer per field).
type BrandingRow = {
  accent_color: string | null;
  quote_footer: string | null;
  logo_path: string | null;
};

export async function updateBrandingAction(formData: FormData): Promise<ActionResult> {
  const guard = await guardTenantAction("settings.manage", "settings.branding");
  if (!guard.ok) return guard.failure;
  const { session } = guard;

  const parsed = brandingSchema.safeParse({
    accentColor: formData.get("accentColor"),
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
        select accent_color, quote_footer, logo_path
        from public.tenants for update
      `);
      const before = rows[0];
      if (!before) throw new Error("Tenant row not visible in verified context");
      previousLogo = before.logo_path;
      const nextLogo = newLogoPath ?? (v.removeLogo ? null : before.logo_path);
      const after: BrandingRow = {
        accent_color: v.accentColor.toLowerCase(),
        quote_footer: v.quoteFooter || null,
        logo_path: nextLogo,
      };
      // RLS (tenants_update_own) also requires tenant_admin; tenant id comes from the context.
      const updated = await tx.execute(sql`
        update public.tenants set
          accent_color = ${after.accent_color},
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

// ---------------------------------------------------------------------------
// Business & tax profile (tenant_admin) and the signed-in user's own display name
// ---------------------------------------------------------------------------
type BusinessRow = {
  updated_at: string;
  country_code: string;
  name: string;
  legal_name: string | null;
  support_email: string | null;
  support_phone: string | null;
  registered_address: Record<string, unknown>;
  timezone: string | null;
  weight_unit: string | null;
  dimension_unit: string | null;
  invoice_footer: string | null;
  upi_id: string | null;
  upi_payee_name: string | null;
  base_currency: string | null;
};

type TaxRow = { id: string; tax_regime: string; country_code: string; config: Record<string, unknown>; updated_at: string };

/** Field-level rejection raised inside the transaction (nothing written yet; rolls back cleanly). */
class ProfileFieldError extends Error {
  readonly fieldErrors: Record<string, string[]>;
  constructor(fieldErrors: Record<string, string[]>) {
    super("Business profile field rejected");
    this.name = "ProfileFieldError";
    this.fieldErrors = fieldErrors;
  }
}

function configString(config: Record<string, unknown>, key: string): string | null {
  const v = config[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Edit the workspace business profile and the default tax profile's seller registration
 * (tax_id / home_region / eori). Country and tax regime stay fixed; base currency is editable only
 * until the first order / invoice / quotation / credit note (tenants_10_base_currency_lock backs
 * this up). Issued documents keep their seller snapshot. One audit row per changed record.
 */
export async function updateBusinessProfileAction(
  input: BusinessProfileUpdateInput
): Promise<ActionResultWith<{ updatedAt: string; taxProfileUpdatedAt: string | null }>> {
  const guard = await guardTenantAction("settings.manage", "settings.business_profile");
  if (!guard.ok) return guard.failure;
  const { session } = guard;
  const parsed = businessProfileUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;

  try {
    const result = await withTenant(async (tx) => {
      await requireRoleLocked(tx, ["tenant_admin"]);
      // NO KEY UPDATE: a document being created holds a key-share lock on this row and must not wait for this edit
      // while the currency trigger below waits for that document.
      const tenants = await tx.execute<BusinessRow>(sql`
        select updated_at, country_code, name, legal_name, support_email, support_phone, registered_address,
               timezone, weight_unit, dimension_unit, invoice_footer, upi_id, upi_payee_name, base_currency
        from public.tenants for no key update
      `);
      const before = tenants[0];
      if (!before) throw new Error("Tenant row not visible in verified context");
      assertFresh(before.updated_at, v.expectedUpdatedAt);

      // NO KEY UPDATE here too: a first document checks its foreign key to this row.
      const taxRows = await tx.execute<TaxRow>(sql`
        select id, tax_regime, country_code, config, updated_at from public.tax_profiles
        where is_default order by created_at limit 1 for no key update
      `);
      const tax = taxRows[0] ?? null;
      if (tax ? v.expectedTaxProfileUpdatedAt === null : v.expectedTaxProfileUpdatedAt !== null) {
        throw new StaleRecordError();
      }
      if (tax) assertFresh(tax.updated_at, v.expectedTaxProfileUpdatedAt ?? undefined);

      // Tax registration is validated against the stored regime, never a client-chosen one.
      let registration: { taxId: string | null; homeRegion: string | null; eori: string | null } | null = null;
      if (tax) {
        const checked = validateTaxRegistration({
          regime: tax.tax_regime,
          countryCode: tax.country_code,
          taxId: v.tax.taxId,
          homeRegion: v.tax.homeRegion,
          eori: v.tax.eori,
        });
        if (!checked.ok) {
          throw new ProfileFieldError(
            Object.fromEntries(Object.entries(checked.errors).map(([field, code]) => [field, [code as string]]))
          );
        }
        registration = checked.value;
      } else if (v.tax.taxId || v.tax.homeRegion || v.tax.eori) {
        throw new ProfileFieldError({ taxId: ["no_tax_profile"] });
      }

      if (v.baseCurrency !== before.base_currency) {
        const locked = await tx.execute<{ locked: boolean }>(sql`
          select (exists (select 1 from public.orders) or exists (select 1 from public.invoices)
                  or exists (select 1 from public.quotations) or exists (select 1 from public.credit_notes)) as locked
        `);
        if (locked[0]?.locked) throw new ProfileFieldError({ baseCurrency: ["base_currency_locked"] });
      }

      const address: Record<string, string> = { countryCode: before.country_code.trim() };
      for (const [key, value] of Object.entries(v.address)) if (value) address[key] = value;
      const after = {
        name: v.name,
        legal_name: v.legalName,
        support_email: v.supportEmail,
        support_phone: v.supportPhone,
        registered_address: address,
        timezone: v.timezone,
        weight_unit: v.weightUnit,
        dimension_unit: v.dimensionUnit,
        invoice_footer: v.invoiceFooter,
        upi_id: v.upiId === undefined ? before.upi_id : v.upiId,
        upi_payee_name: v.upiPayeeName === undefined ? before.upi_payee_name : v.upiPayeeName,
        base_currency: v.baseCurrency,
      };
      // RLS tenants_update_own also requires tenant_admin; the id comes from the verified context.
      const updated = await tx.execute<{ updated_at: string }>(sql`
        update public.tenants set
          name = ${after.name}, legal_name = ${after.legal_name},
          support_email = ${after.support_email}, support_phone = ${after.support_phone},
          registered_address = ${JSON.stringify(after.registered_address)}::jsonb,
          timezone = ${after.timezone}, weight_unit = ${after.weight_unit}, dimension_unit = ${after.dimension_unit},
          invoice_footer = ${after.invoice_footer}, upi_id = ${after.upi_id}, upi_payee_name = ${after.upi_payee_name},
          base_currency = ${after.base_currency}
        where id = app.current_tenant_id()
        returning updated_at
      `);
      if (updated.length !== 1) throw Object.assign(new Error("Business profile update not permitted"), { code: "42501" });
      await logAction(tx, {
        action: AUDIT_ACTIONS.settingsUpdated,
        entityType: "business_profile",
        entityId: session.tenantId,
        summary: "Business profile updated",
        // Same keys as `after` (lock stamp and read-only country excluded).
        before: {
          name: before.name,
          legal_name: before.legal_name,
          support_email: before.support_email,
          support_phone: before.support_phone,
          registered_address: before.registered_address,
          timezone: before.timezone,
          weight_unit: before.weight_unit,
          dimension_unit: before.dimension_unit,
          invoice_footer: before.invoice_footer,
          upi_id: before.upi_id,
          upi_payee_name: before.upi_payee_name,
          base_currency: before.base_currency,
        },
        after: { ...after },
      });

      if (tax && registration) {
        const beforeReg = {
          tax_id: configString(tax.config, "tax_id"),
          home_region: configString(tax.config, "home_region"),
          eori: configString(tax.config, "eori"),
        };
        const afterReg = { tax_id: registration.taxId, home_region: registration.homeRegion, eori: registration.eori };
        if (JSON.stringify(beforeReg) !== JSON.stringify(afterReg)) {
          // Only the three seller-registration keys change; rates / inclusive flag are untouched.
          await tx.execute(sql`
            update public.tax_profiles
            set config = (config - 'tax_id' - 'home_region' - 'eori') || jsonb_strip_nulls(${JSON.stringify(afterReg)}::jsonb)
            where id = ${tax.id}::uuid
          `);
          await logAction(tx, {
            action: AUDIT_ACTIONS.taxProfileUpdated,
            entityType: "tax_profile",
            entityId: tax.id,
            summary: "Seller tax registration updated",
            before: beforeReg,
            after: afterReg,
            metadata: { tax_regime: tax.tax_regime },
          });
        }
      }
      let taxUpdatedAt: string | null = null;
      if (tax) {
        const t = await tx.execute<{ updated_at: string }>(sql`select updated_at from public.tax_profiles where id = ${tax.id}::uuid`);
        taxUpdatedAt = t[0]?.updated_at ?? tax.updated_at;
      }
      return { updatedAt: updated[0]?.updated_at ?? before.updated_at, taxUpdatedAt };
    });
    revalidatePath("/", "layout");
    return {
      ok: true,
      data: {
        updatedAt: new Date(result.updatedAt).toISOString(),
        taxProfileUpdatedAt: result.taxUpdatedAt ? new Date(result.taxUpdatedAt).toISOString() : null,
      },
    };
  } catch (err) {
    if (err instanceof ProfileFieldError) return { ok: false, error: "invalid_input", fieldErrors: err.fieldErrors };
    const failure: ActionFailure = catalogFailure(err, "settings-business-profile");
    // DB backstop (tenants_10_base_currency_lock) for a document created after the check above.
    if (failure.fieldErrors?.base_currency) {
      return { ok: false, error: "invalid_input", fieldErrors: { baseCurrency: ["base_currency_locked"] } };
    }
    return failure;
  }
}

/** Products still carry a code this save would remove; nothing is written. */
class TaxCodeInUseError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super("Tax code still used by products");
    this.name = "TaxCodeInUseError";
    this.detail = detail;
  }
}

/**
 * Settings -> Tax rates (tenant_admin): replaces `default_rate` and `rates` of the default tax profile and
 * nothing else in its config. A code that live products still use cannot be removed; changing only its
 * capitals is a rename. Documents store their own tax lines, so earlier orders and invoices do not change.
 */
export async function updateTaxRatesAction(input: TaxRatesUpdateInput): Promise<ActionResultWith<{ updatedAt: string }>> {
  const guard = await guardTenantAction("settings.manage", "settings.tax_rates");
  if (!guard.ok) return guard.failure;
  const parsed = taxRatesUpdateSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_input", fieldErrors: taxRateFieldErrors(parsed.error) };
  const v = parsed.data;

  try {
    const updatedAt = await withTenant(async (tx) => {
      await requireRoleLocked(tx, ["tenant_admin"]);
      // Waits for product saves that are assigning a code; the in-use check below then counts them.
      await lockTaxCodes(tx, "edit");
      const rows = await tx.execute<TaxRow>(sql`
        select id, tax_regime, country_code, config, updated_at from public.tax_profiles
        where is_default order by created_at limit 1 for no key update
      `);
      const tax = rows[0];
      if (!tax) throw Object.assign(new Error("Default tax profile not found"), { code: "OM002" });
      assertFresh(tax.updated_at, v.expectedUpdatedAt);
      if (tax.tax_regime === "NONE") throw new ProfileFieldError({ defaultRate: ["regime_no_tax"] });

      const before = readTaxRates(tax.config);
      // Regions and groups have no editor yet: their profiles only take a default rate here.
      const usesCodes = regimeUsesTaxCodes(tax.tax_regime);
      if (!usesCodes && v.codes.length > 0) throw new ProfileFieldError({ codes: ["regime_no_codes"] });
      const codes = usesCodes ? v.codes : before.codes;

      const removed = removedTaxCodes(before.codes, codes).map(normalizeTaxCode);
      if (removed.length > 0) {
        const used = await tx.execute<{ code: string; n: number }>(sql`
          select lower(btrim(tax_code)) as code, count(*)::int as n from public.products
          where deleted_at is null
            and lower(btrim(tax_code)) in (${sql.join(removed.map((c) => sql`${c}`), sql`, `)})
          group by 1 order by 1
        `);
        if (used.length > 0) {
          const spelling = new Map(before.codes.map((r) => [normalizeTaxCode(r.code), r.code]));
          throw new TaxCodeInUseError(used.map((u) => `${spelling.get(u.code) ?? u.code}: ${u.n}`).join(", "));
        }
      }

      const beforeConfig = { default_rate: before.defaultRate, rates: Object.fromEntries(before.codes.map((r) => [r.code, r.rate])), rate_categories: mergeRateCategories(before.codes, before.codes) };
      const afterConfig = { default_rate: v.defaultRate, rates: Object.fromEntries(codes.map((r) => [r.code, r.rate])), rate_categories: mergeRateCategories(before.codes, codes) };
      const patch = usesCodes ? afterConfig : { default_rate: v.defaultRate };
      // RLS tax_profiles_admin_update also requires tenant_admin; the tenant comes from the verified context.
      const updated = await tx.execute<{ updated_at: string }>(sql`
        update public.tax_profiles set config = config || ${JSON.stringify(patch)}::jsonb
        where id = ${tax.id}::uuid
        returning updated_at
      `);
      if (!updated[0]) throw Object.assign(new Error("Tax rates update not permitted"), { code: "42501" });
      await logAction(tx, {
        action: AUDIT_ACTIONS.taxProfileUpdated,
        entityType: "tax_profile",
        entityId: tax.id,
        summary: "Tax rates updated",
        before: beforeConfig,
        after: afterConfig,
        metadata: { tax_regime: tax.tax_regime },
      });
      return updated[0].updated_at;
    });
    revalidatePath("/", "layout");
    return { ok: true, data: { updatedAt: new Date(updatedAt).toISOString() } };
  } catch (err) {
    if (err instanceof ProfileFieldError) return { ok: false, error: "invalid_input", fieldErrors: err.fieldErrors };
    if (err instanceof TaxCodeInUseError) return { ok: false, error: "tax_code_in_use", detail: err.detail };
    return catalogFailure(err, "settings-tax-rates");
  }
}

/** One key of the tax profile (app.rpc_transport_default_set); the rates beside it are never sent, so they cannot be lost. */
async function setDefaultTransport(tx: DbTx, productId: string | null, expectedUpdatedAt: string): Promise<string> {
  const before = await loadDefaultTransport(tx);
  const rows = await tx.execute<{ tax_profile_id: string; old_product_id: string; new_product_id: string; updated_at: string }>(sql`
    select * from app.rpc_transport_default_set(${productId}::uuid, ${expectedUpdatedAt}::timestamptz)
  `);
  const row = rows[0];
  if (!row) throw new Error("rpc_transport_default_set returned no row");
  if (row.old_product_id !== row.new_product_id) {
    const after = await loadDefaultTransport(tx);
    // "" = none: the audit redaction in SQL stores a nested null as {}.
    await logAction(tx, {
      action: AUDIT_ACTIONS.taxProfileUpdated,
      entityType: "tax_profile",
      entityId: row.tax_profile_id,
      summary: "Default transport item changed",
      before: { default_transport_item: before?.sku ?? row.old_product_id },
      after: { default_transport_item: after?.sku ?? "" },
    });
  }
  return new Date(row.updated_at).toISOString();
}

/** Settings -> Tax rates: which Service item is the transport charge (null = none). Admin and operations. */
export async function saveTransportSettingsAction(
  input: z.input<typeof transportSettingsSchema>
): Promise<ActionResultWith<{ updatedAt: string }>> {
  const guard = await guardTenantAction("catalog.manage", "settings.transport");
  if (!guard.ok) return guard.failure;
  const parsed = transportSettingsSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const updatedAt = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      return setDefaultTransport(tx, parsed.data.productId, parsed.data.expectedUpdatedAt);
    });
    revalidatePath("/", "layout");
    return { ok: true, data: { updatedAt } };
  } catch (err) {
    return catalogFailure(err, "settings-transport");
  }
}

const TRANSPORT_SKU = "SRV-TRANSPORT";
/** SAC for goods transport in India. Other countries have no code for it. */
const TRANSPORT_SAC_INDIA = "9965";

/**
 * One click: the "Transport charge" service, made the default. An item from an earlier click is used again. A double click
 * sends the same expectedUpdatedAt twice: the second one waits for the lock, is refused as `stale` and creates nothing.
 */
export async function createDefaultTransportServiceAction(
  input: z.input<typeof transportServiceCreateSchema>
): Promise<ActionResultWith<{ productId: string; sku: string; updatedAt: string }>> {
  const guard = await guardTenantAction("catalog.manage", "settings.transport_create");
  if (!guard.ok) return guard.failure;
  const parsed = transportServiceCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      await lockTaxCodes(tx, "edit");
      const profiles = await tx.execute<{ tax_regime: string; updated_at: string }>(sql`
        select tax_regime, updated_at from public.tax_profiles where is_default order by created_at limit 1
      `);
      if (!profiles[0]) throw Object.assign(new Error("Default tax profile not found"), { code: "OM002" });
      assertFresh(profiles[0].updated_at, parsed.data.expectedUpdatedAt);
      const taken = await tx.execute<{ id: string; sku: string; transport: boolean }>(sql`
        select id, sku, item_kind = 'service' and is_transport_service as transport from public.products
        where deleted_at is null and lower(sku) ~ ${`^${TRANSPORT_SKU.toLowerCase()}(-[0-9]+)?$`} order by created_at, id
      `);
      let item = taken.find((p) => p.transport);
      if (!item) {
        const used = new Set(taken.map((p) => p.sku.toLowerCase()));
        let sku = TRANSPORT_SKU;
        for (let n = 2; used.has(sku.toLowerCase()); n += 1) sku = `${TRANSPORT_SKU}-${n}`;
        const hsnSac = profiles[0].tax_regime === "IN_GST" ? TRANSPORT_SAC_INDIA : null;
        const created = await tx.execute<{ id: string }>(sql`
          insert into public.products (tenant_id, sku, name, uom, selling_price, hsn_sac, item_kind, is_sellable, is_transport_service, service_tax_mode, track_inventory)
          values (app.current_tenant_id(), ${sku}, 'Transport charge', 'ea', 0, ${hsnSac}, 'service', true, true, 'same_as_goods', false)
          returning id
        `);
        if (!created[0]) throw new Error("Transport service insert returned no id");
        item = { id: created[0].id, sku, transport: true };
        await logAction(tx, {
          action: AUDIT_ACTIONS.catalogProductCreated,
          entityType: "product",
          entityId: item.id,
          summary: `Product created: ${sku}`,
          after: { sku, name: "Transport charge", hsn_sac: hsnSac ?? "", item_kind: "service", is_transport_service: true, service_tax_mode: "same_as_goods" },
        });
      }
      return { productId: item.id, sku: item.sku, updatedAt: await setDefaultTransport(tx, item.id, parsed.data.expectedUpdatedAt) };
    });
    revalidatePath("/", "layout");
    return { ok: true, data };
  } catch (err) {
    return catalogFailure(err, "settings-transport-create");
  }
}

/**
 * The signed-in user edits their own display name. Self-scoped by `app.current_app_user_id()` and
 * the users_update_self policy; only `full_name` is writable (no role, tenant or email changes).
 */
export async function updateMyProfileAction(input: MyProfileUpdateInput): Promise<ActionResult> {
  const guard = await guardTenantAction(null, "settings.my_profile");
  if (!guard.ok) return guard.failure;
  const parsed = myProfileUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const { fullName } = parsed.data;

  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ id: string; full_name: string | null }>(sql`
        select id, full_name from public.users where id = app.current_app_user_id() and deleted_at is null for update
      `);
      const me = rows[0];
      if (!me) throw Object.assign(new Error("User row not found"), { code: "OM002" });
      if (me.full_name === fullName) return;
      const updated = await tx.execute(sql`
        update public.users set full_name = ${fullName} where id = app.current_app_user_id()
      `);
      if (updated.count !== 1) throw Object.assign(new Error("Profile update not permitted"), { code: "42501" });
      await logAction(tx, {
        action: AUDIT_ACTIONS.userProfileUpdated,
        entityType: "user",
        entityId: me.id,
        summary: "Display name updated",
        before: { full_name: me.full_name },
        after: { full_name: fullName },
      });
    });
  } catch (err) {
    return toActionFailure(err, "settings-my-profile");
  }
  revalidatePath("/", "layout");
  return { ok: true };
}
