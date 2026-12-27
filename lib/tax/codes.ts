import "server-only";

import { sql, type SQL } from "drizzle-orm";

import type { DbTx } from "@/lib/db";

import { CODE_REGIMES, regimeUsesTaxCodes } from "./engine";
import { readTaxRates, taxCodeState, type TaxCodeTable } from "./rates";

/**
 * Tenant lock on the tax code table. Saves that put a code on a product share it, so they never wait for
 * each other; Settings -> Tax rates takes it alone, so a code cannot be removed while it is being assigned.
 *
 * An advisory lock, not FOR SHARE on tax_profiles: that needs its UPDATE policy, which only a tenant_admin
 * passes, so an operations_manager would read no row. Order everywhere: role lock, this lock, then rows.
 */
export async function lockTaxCodes(tx: DbTx, mode: "assign" | "edit"): Promise<void> {
  const key = sql`pg_catalog.hashtextextended('tax_codes:' || app.current_tenant_id()::text, 0)`;
  await tx.execute(
    mode === "assign" ? sql`select pg_advisory_xact_lock_shared(${key})` : sql`select pg_advisory_xact_lock(${key})`
  );
}

/** The default profile's codes, or null for a workspace without one. RLS scopes it to the tenant. */
export async function loadTaxCodes(tx: DbTx): Promise<TaxCodeTable | null> {
  const rows = await tx.execute<{ tax_regime: string; config: Record<string, unknown> | null }>(sql`
    select tax_regime, config from public.tax_profiles where is_default order by created_at limit 1
  `);
  const profile = rows[0];
  if (!profile) return null;
  return { usesCodes: regimeUsesTaxCodes(profile.tax_regime), isGst: profile.tax_regime === "IN_GST", ...readTaxRates(profile.config) };
}

/** A newly assigned code has no rate in this workspace; nothing is written. */
export class UnknownTaxCodeError extends Error {
  constructor() {
    super("Tax code has no rate");
    this.name = "UnknownTaxCodeError";
  }
}

/**
 * Shares the lock, then returns a finder: the code as the tenant spells it, or null when it has no rate.
 * Regimes that do not use codes accept any. Call it before locking products; the table is read in its own
 * statement after the lock is held, so a removal that has just committed is seen.
 */
export async function lockedTaxCodeFinder(tx: DbTx): Promise<(taxCode: string) => string | null> {
  await lockTaxCodes(tx, "assign");
  const table = await loadTaxCodes(tx);
  return (taxCode) => {
    const state = taxCodeState(taxCode, table);
    return state.kind === "known" || state.kind === "plain" ? state.code : null;
  };
}

/** For a code that is new to the product: throws when it has no rate. */
export async function assignableTaxCode(tx: DbTx, taxCode: string | null): Promise<string | null> {
  if (taxCode === null) return null;
  const code = (await lockedTaxCodeFinder(tx))(taxCode);
  if (code === null) throw new UnknownTaxCodeError();
  return code;
}

const CODE_REGIME_LIST = sql.join(
  [...CODE_REGIMES].map((r) => sql`${r}`),
  sql`, `
);

/**
 * SQL twin of the rule above for `products p`: true when its code has no rate. The subquery is not
 * correlated, so Postgres reads the profile once. It is null (not true) where codes are not used.
 */
export const UNKNOWN_TAX_CODE: SQL = sql`(p.tax_code is not null and lower(btrim(p.tax_code)) <> all ((
  select case when tp.tax_regime in (${CODE_REGIME_LIST}) then array(
    select lower(btrim(k)) from jsonb_object_keys(
      case when jsonb_typeof(tp.config -> 'rates') = 'object' then tp.config -> 'rates' else '{}'::jsonb end
    ) k
  ) end
  from public.tax_profiles tp where tp.is_default order by tp.created_at limit 1
)::text[]))`;
