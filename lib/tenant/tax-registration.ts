/**
 * Country-aware seller tax registration rules for the default tax profile. Pure and client-safe.
 * The regime comes from the stored tax profile (never from the form), so an India GSTIN rule is
 * only ever applied to an IN_GST profile and a UK / EU / GCC / US tenant gets its own format.
 *
 * Stored in tax_profiles.config as `tax_id`, `home_region` and `eori` — the keys the invoice
 * seller snapshot (app.invoice_from_order) and the TaxEngine already read.
 */
export type TaxIdKind = "gstin" | "vat" | "trn" | "ein" | "bn" | "tax_id";

export type TaxRegistrationInput = {
  regime: string;
  countryCode: string;
  taxId: string | null;
  homeRegion: string | null;
  eori: string | null;
};

export type TaxRegistrationValue = { taxId: string | null; homeRegion: string | null; eori: string | null };

export type TaxRegistrationResult =
  | { ok: true; value: TaxRegistrationValue }
  | { ok: false; errors: Partial<Record<"taxId" | "homeRegion" | "eori", string>> };

export function taxIdKindFor(regime: string): TaxIdKind {
  switch (regime) {
    case "IN_GST":
      return "gstin";
    case "UK_VAT":
    case "EU_VAT":
      return "vat";
    case "AE_VAT":
    case "GCC_VAT":
      return "trn";
    case "US_SALES_TAX":
      return "ein";
    case "CA_SALES_TAX":
      return "bn";
    default:
      return "tax_id";
  }
}

/** EORI is a customs number for UK / EU sellers only. */
export function regimeUsesEori(regime: string): boolean {
  return regime === "UK_VAT" || regime === "EU_VAT";
}

/** home_region means the GST state code (IN), state / province (US, CA). Other regimes ignore it. */
export function regimeUsesHomeRegion(regime: string): boolean {
  return regime === "IN_GST" || regime === "US_SALES_TAX" || regime === "CA_SALES_TAX";
}

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GSTIN_FORMAT = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
/** GST state / UT codes (01-38) and 97 "Other Territory". */
const GST_STATE_CODE = /^(0[1-9]|[12][0-9]|3[0-8]|97)$/;

/** GSTIN check digit (mod-36 weighted, GSTN specification). */
export function gstinCheckDigit(first14: string): string | null {
  if (!/^[0-9A-Z]{14}$/.test(first14)) return null;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const value = GSTIN_CHARS.indexOf(first14[i]);
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36];
}

export function isValidGstin(value: string): boolean {
  return GSTIN_FORMAT.test(value) && gstinCheckDigit(value.slice(0, 14)) === value[14];
}

/** VAT number country prefix: ISO code except Greece (EL). */
function vatPrefixFor(countryCode: string): string {
  return countryCode === "GR" ? "EL" : countryCode;
}

const UK_VAT = /^(GB|XI)([0-9]{9}|[0-9]{12}|GD[0-4][0-9]{2}|HA[5-9][0-9]{2})$/;
const EU_VAT_BODY = /^[0-9A-Z]{2,13}$/;
const UK_EORI = /^(GB|XI)[0-9]{12}$/;
const EU_EORI = /^[A-Z]{2}[0-9A-Z]{1,15}$/;
const TRN = /^[0-9]{15}$/;
const EIN = /^([0-9]{2})-?([0-9]{7})$/;
const CA_BN = /^[0-9]{9}(RT[0-9]{4})?$/;
const REGION_CODE = /^[A-Z]{2}$/;
/** Same rule as onboarding (app.rpc_onboard_tenant) for regimes without a national format. */
const GENERIC_TAX_ID = /^[A-Za-z0-9 -]{2,32}$/;

function compact(value: string | null): string | null {
  if (value === null) return null;
  const v = value.replace(/[\s.]/g, "").toUpperCase();
  return v.length === 0 ? null : v;
}

export function validateTaxRegistration(input: TaxRegistrationInput): TaxRegistrationResult {
  const errors: Partial<Record<"taxId" | "homeRegion" | "eori", string>> = {};
  const country = input.countryCode.trim().toUpperCase();
  let taxId = input.regime === "CUSTOM" || input.regime === "NONE"
    ? (input.taxId?.trim() || null)
    : compact(input.taxId);
  let homeRegion = regimeUsesHomeRegion(input.regime) ? compact(input.homeRegion) : null;
  const eori = regimeUsesEori(input.regime) ? compact(input.eori) : null;

  switch (input.regime) {
    case "IN_GST":
      if (taxId !== null) {
        if (!GSTIN_FORMAT.test(taxId)) errors.taxId = "invalid_gstin";
        else if (!isValidGstin(taxId)) errors.taxId = "invalid_gstin_checksum";
      }
      if (homeRegion !== null && !GST_STATE_CODE.test(homeRegion)) errors.homeRegion = "invalid_state_code";
      if (taxId !== null && !errors.taxId) {
        // The first two GSTIN digits are the state of registration.
        if (homeRegion === null) homeRegion = taxId.slice(0, 2);
        else if (!errors.homeRegion && homeRegion !== taxId.slice(0, 2)) errors.homeRegion = "gstin_state_mismatch";
      }
      break;
    case "UK_VAT":
      if (taxId !== null) {
        const withPrefix = /^(GB|XI)/.test(taxId) ? taxId : `GB${taxId}`;
        if (!UK_VAT.test(withPrefix)) errors.taxId = "invalid_vat";
        else taxId = withPrefix;
      }
      if (eori !== null && !UK_EORI.test(eori)) errors.eori = "invalid_eori";
      break;
    case "EU_VAT": {
      const prefix = vatPrefixFor(country);
      if (taxId !== null) {
        const withPrefix = taxId.startsWith(prefix) ? taxId : `${prefix}${taxId}`;
        if (!EU_VAT_BODY.test(withPrefix.slice(prefix.length))) errors.taxId = "invalid_vat";
        else taxId = withPrefix;
      }
      if (eori !== null && !(EU_EORI.test(eori) && eori.startsWith(country))) errors.eori = "invalid_eori";
      break;
    }
    case "AE_VAT":
    case "GCC_VAT":
      if (taxId !== null && !TRN.test(taxId)) errors.taxId = "invalid_trn";
      break;
    case "US_SALES_TAX": {
      if (taxId !== null) {
        const m = EIN.exec(taxId);
        if (!m) errors.taxId = "invalid_ein";
        else taxId = `${m[1]}-${m[2]}`;
      }
      if (homeRegion !== null && !REGION_CODE.test(homeRegion)) errors.homeRegion = "invalid_region";
      break;
    }
    case "CA_SALES_TAX":
      if (taxId !== null && !CA_BN.test(taxId)) errors.taxId = "invalid_bn";
      if (homeRegion !== null && !REGION_CODE.test(homeRegion)) errors.homeRegion = "invalid_region";
      break;
    default:
      if (taxId !== null && !GENERIC_TAX_ID.test(taxId)) errors.taxId = "invalid_tax_id";
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { taxId, homeRegion, eori } };
}
