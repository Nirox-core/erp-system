import "server-only";

import { sql } from "drizzle-orm";

import { can } from "@/lib/auth/rbac";
import { withTenant } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { SettingsForbiddenError } from "@/lib/tenant/queries";
import { isMembershipRole } from "@/types";

import { normalizeTaxCode, regimeUsesTaxCodes } from "./engine";
import { readTaxRates, type TaxCodeRate } from "./rates";
import { listServices, loadDefaultTransport } from "./transport";
import type { TransportSettingsDTO } from "./transport-schemas";

export type TaxRatesDTO = {
  name: string;
  regime: string;
  pricesIncludeTax: boolean;
  usesCodes: boolean;
  defaultRate: string | null;
  codes: (TaxCodeRate & { products: number })[];
  /** Codes on live products that have no rate here. */
  unknownCodes: { code: string; products: number }[];
  /** Pass back as expectedUpdatedAt. */
  updatedAt: string;
};

/** The default tax profile's rates and where each code is used (settings.view; tenant_admin edits). */
export async function getTaxRates(): Promise<TaxRatesDTO | null> {
  return withTenant(async (tx) => {
    // Role re-derived by Postgres from tenant_memberships for this verified session.
    const roleRows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
    const role = roleRows[0]?.role ?? null;
    if (!isMembershipRole(role) || !can(role, "settings.view")) throw new SettingsForbiddenError();

    const rows = await tx.execute<{
      name: string;
      tax_regime: string;
      config: Record<string, unknown> | null;
      updated_at: DbTimestamp;
    }>(sql`
      select name, tax_regime, config, updated_at from public.tax_profiles
      where is_default order by created_at limit 1
    `);
    const profile = rows[0];
    if (!profile) return null;
    const usesCodes = regimeUsesTaxCodes(profile.tax_regime);
    const used = usesCodes
      ? await tx.execute<{ key: string; code: string; n: number }>(sql`
          select lower(btrim(tax_code)) as key, min(btrim(tax_code)) as code, count(*)::int as n
          from public.products
          where deleted_at is null and tax_code is not null
          group by 1 order by 1
        `)
      : [];
    const counts = new Map(used.map((u) => [u.key, u.n]));
    const rates = readTaxRates(profile.config);
    const known = new Set(rates.codes.map((r) => normalizeTaxCode(r.code)));
    return {
      name: profile.name,
      regime: profile.tax_regime,
      pricesIncludeTax: profile.config?.prices_include_tax === true,
      usesCodes,
      defaultRate: rates.defaultRate,
      codes: rates.codes.map((r) => ({ ...r, products: counts.get(normalizeTaxCode(r.code)) ?? 0 })),
      unknownCodes: used.filter((u) => !known.has(u.key)).map((u) => ({ code: u.code, products: u.n })),
      updatedAt: toIso(profile.updated_at),
    };
  });
}

/** The default transport item and the services to choose from. Whoever writes bills needs it, so catalog.view decides. */
export async function getTransportSettings(): Promise<TransportSettingsDTO | null> {
  return withTenant(async (tx) => {
    const roleRows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
    const role = roleRows[0]?.role ?? null;
    if (!isMembershipRole(role) || !can(role, "catalog.view")) throw new SettingsForbiddenError();
    const rows = await tx.execute<{ tax_regime: string; config: Record<string, unknown> | null; updated_at: DbTimestamp }>(sql`
      select tax_regime, config, updated_at from public.tax_profiles where is_default order by created_at limit 1
    `);
    const profile = rows[0];
    if (!profile) return null;
    return {
      defaultService: await loadDefaultTransport(tx),
      services: await listServices(tx),
      ratesMissing: regimeUsesTaxCodes(profile.tax_regime) && readTaxRates(profile.config).codes.length === 0,
      isGst: profile.tax_regime === "IN_GST",
      updatedAt: toIso(profile.updated_at),
    };
  });
}
