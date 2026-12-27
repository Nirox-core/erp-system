/**
 * TaxEngine: profile-driven document tax for every supported regime. Pure and deterministic
 * (BigInt fixed point, no float, no I/O) so the server action, the POS preview and the unit tests
 * all produce byte-identical totals, which app.doc_validate_lines / app.doc_check_totals re-verify.
 *
 * Regimes (tax_profiles.tax_regime):
 *   IN_GST        CGST + SGST (intra-state) or IGST (inter-state); exports zero-rated.
 *   UK_VAT/EU_VAT VAT; B2B cross-border reverse charge (buyer VAT id, other country) -> 0 + note.
 *   AE_VAT/GCC_VAT VAT (TRN on documents; ZATCA QR metadata built separately).
 *   US_SALES_TAX  SALES_TAX per destination region from config.rates_by_region (or a resolver hook).
 *   CA_SALES_TAX  GST / HST / PST / QST per province from config.components_by_region.
 *   CUSTOM        named component groups from config.groups (Rest of World).
 *   NONE          no tax.
 * Nothing here assumes India or a currency: currency only decides minor units.
 */
import {
  MoneyError,
  currencyMinorUnits,
  extractTaxable,
  formatUnits,
  lineGross,
  parseUnits,
  percentOf,
  shareOf,
  sumUnits,
} from "../money/decimal.ts";

export const TAX_REGIMES = [
  "IN_GST",
  "UK_VAT",
  "EU_VAT",
  "AE_VAT",
  "GCC_VAT",
  "US_SALES_TAX",
  "CA_SALES_TAX",
  "CUSTOM",
  "NONE",
] as const;
export type TaxRegime = (typeof TAX_REGIMES)[number];

/** Regimes where the product's tax code picks the rate. The others use regions or groups. */
export const CODE_REGIMES: ReadonlySet<string> = new Set(["IN_GST", "UK_VAT", "EU_VAT", "AE_VAT", "GCC_VAT"]);
export const regimeUsesTaxCodes = (regime: string): boolean => CODE_REGIMES.has(regime);

export type SupplyType = "intra_state" | "inter_state" | "export" | "domestic" | "cross_border";

export interface TaxComponentRate {
  code: string;
  rate: string;
}

/** tax_profiles.config (validated shape; unknown keys ignored). */
export interface TaxProfileConfig {
  tax_id?: string;
  home_region?: string;
  prices_include_tax?: boolean;
  default_rate?: string;
  /** product.tax_code -> rate (e.g. {"GST5": "5", "GST18": "18", "ZERO": "0"}). */
  rates?: Record<string, string>;
  /** US: destination state -> combined rate. */
  rates_by_region?: Record<string, string>;
  /** CA (and any split regime): region -> components. */
  components_by_region?: Record<string, TaxComponentRate[]>;
  /** CUSTOM: group -> components; default_group used when the line has none. */
  groups?: Record<string, TaxComponentRate[]>;
  default_group?: string;
  /** Cash rounding step for the grand total ("1" -> whole units, "0.05" -> CHF style). */
  cash_rounding?: string;
  eori?: string;
}

export interface TaxProfile {
  regime: TaxRegime;
  pricesIncludeTax: boolean;
  /** ISO country of the seller (tenant). */
  sellerCountry: string;
  config: TaxProfileConfig;
}

export interface TaxLineInput {
  quantity: string;
  unitPrice: string;
  discount?: string;
  /** Resolved server-side from the product tax code (never from the client). */
  taxCode?: string | null;
  /** A rate already stored on the document, where a code picks the rate: it wins over today's rate of the code. */
  rate?: string;
  /** CUSTOM regime: component group. */
  taxGroup?: string | null;
}

export interface TaxContext {
  currency: string;
  /** Destination state / province / region code (IN: GST state code, US: state, CA: province). */
  placeOfSupply?: string | null;
  buyerCountry?: string | null;
  buyerTaxId?: string | null;
  /** Explicit reverse charge (e.g. domestic RCM categories); cross-border B2B VAT is detected. */
  reverseCharge?: boolean;
  /** Apply config.cash_rounding to the grand total (POS cash bills). */
  cashRounding?: boolean;
  /** Supply type already stored on the document: one line is priced again without moving the sale elsewhere. */
  supplyType?: SupplyType | null;
}

/** Optional hook for live sales-tax APIs (US/CA): return components or null to use config. */
export type TaxRateResolver = (input: {
  regime: TaxRegime;
  region: string | null;
  taxCode: string | null;
}) => TaxComponentRate[] | null;

export interface TaxLineResult {
  quantity: string;
  unit_price: string;
  discount: string;
  taxable_value: string;
  tax_rate: string;
  tax_amount: string;
  tax_components: { code: string; rate: string; amount: string }[];
  line_total: string;
}

export interface TaxTotals {
  subtotal: string;
  discount_total: string;
  tax_total: string;
  shipping_total: string;
  rounding_adjustment: string;
  grand_total: string;
}

export interface TaxResult {
  lines: TaxLineResult[];
  totals: TaxTotals;
  supplyType: SupplyType;
  reverseCharge: boolean;
  breakdown: { code: string; rate: string; taxable_value: string; amount: string }[];
  /** Lines charged the default rate because their tax code has no rate (index into `lines`). */
  unknownTaxCodes: UnknownTaxCode[];
}

export interface UnknownTaxCode {
  index: number;
  taxCode: string;
}

export type TaxEngineErrorCode = "invalid_input" | "rate_missing" | "discount_exceeds" | "regime_unsupported";

export class TaxEngineError extends Error {
  readonly code: TaxEngineErrorCode;

  constructor(code: TaxEngineErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "TaxEngineError";
  }
}

const EU = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU",
  "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
]);
const GCC = new Set(["AE", "SA", "BH", "OM", "QA", "KW"]);
const COMPONENT_CODE = /^[A-Z][A-Z0-9_]{0,15}$/;
const ZERO = BigInt(0);

function rateUnits(rate: string): bigint {
  const units = parseUnits(rate, 4);
  if (units < ZERO || units > parseUnits("100")) {
    throw new TaxEngineError("invalid_input", `tax rate out of range: ${rate}`);
  }
  return units;
}

function sameRegion(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.trim().toUpperCase() === b.trim().toUpperCase();
}

/** Tax codes are the same code whatever their capitals or outer spaces (SQL twin: lower(btrim(code))). */
export function normalizeTaxCode(code: string): string {
  return code.trim().toLowerCase();
}

/** The code's own rate: exact spelling first, then ignoring capitals. */
function rateForCode(profile: TaxProfile, taxCode: string | null | undefined): string | undefined {
  const { rates } = profile.config;
  if (!taxCode || !rates) return undefined;
  if (Object.prototype.hasOwnProperty.call(rates, taxCode)) return rates[taxCode];
  const wanted = normalizeTaxCode(taxCode);
  const key = Object.keys(rates).find((k) => normalizeTaxCode(k) === wanted);
  return key === undefined ? undefined : rates[key];
}

/** The code as the tenant spells it, or null when it has no rate or this regime does not use codes. */
export function knownTaxCode(profile: TaxProfile, taxCode: string): string | null {
  const { rates } = profile.config;
  if (!regimeUsesTaxCodes(profile.regime) || !rates) return null;
  if (Object.prototype.hasOwnProperty.call(rates, taxCode)) return taxCode;
  return Object.keys(rates).find((k) => normalizeTaxCode(k) === normalizeTaxCode(taxCode)) ?? null;
}

/** Line rate from the profile: tax code table, then default rate. */
export function resolveLineRate(profile: TaxProfile, taxCode: string | null | undefined): string {
  const own = rateForCode(profile, taxCode);
  if (own !== undefined) return own;
  const { default_rate } = profile.config;
  if (default_rate !== undefined) return default_rate;
  throw new TaxEngineError("rate_missing", `no tax rate for code ${taxCode ?? "(none)"}`);
}

function supplyTypeFor(profile: TaxProfile, ctx: TaxContext): SupplyType {
  const buyer = (ctx.buyerCountry ?? profile.sellerCountry).toUpperCase();
  const seller = profile.sellerCountry.toUpperCase();
  if (profile.regime === "IN_GST") {
    if (buyer !== seller) return "export";
    return sameRegion(ctx.placeOfSupply, profile.config.home_region) || !ctx.placeOfSupply
      ? "intra_state"
      : "inter_state";
  }
  if (buyer === seller) return "domestic";
  if (profile.regime === "EU_VAT" && EU.has(buyer) && EU.has(seller)) return "cross_border";
  if (profile.regime === "GCC_VAT" && GCC.has(buyer) && GCC.has(seller)) return "cross_border";
  return "export";
}

/** Components (code + rate) for one line before amounts are computed. */
function componentsFor(
  profile: TaxProfile,
  ctx: TaxContext,
  line: TaxLineInput,
  supply: SupplyType,
  reverseCharge: boolean,
  resolver?: TaxRateResolver
): TaxComponentRate[] {
  if (reverseCharge || profile.regime === "NONE") return [];
  const region = ctx.placeOfSupply ? ctx.placeOfSupply.trim().toUpperCase() : null;
  const hooked = resolver?.({ regime: profile.regime, region, taxCode: line.taxCode ?? null });
  if (hooked) return hooked;

  switch (profile.regime) {
    case "IN_GST": {
      const rate = line.rate ?? resolveLineRate(profile, line.taxCode);
      if (supply === "export" || parseUnits(rate) === ZERO) return [];
      if (supply === "intra_state") {
        const half = formatUnits(parseUnits(rate) / BigInt(2));
        if (parseUnits(half) * BigInt(2) !== parseUnits(rate)) {
          throw new TaxEngineError("invalid_input", `GST rate ${rate} cannot be split evenly`);
        }
        return [
          { code: "CGST", rate: half },
          { code: "SGST", rate: half },
        ];
      }
      return [{ code: "IGST", rate }];
    }
    case "UK_VAT":
    case "EU_VAT":
    case "AE_VAT":
    case "GCC_VAT": {
      if (supply === "export") return [];
      const rate = line.rate ?? resolveLineRate(profile, line.taxCode);
      return parseUnits(rate) === ZERO ? [] : [{ code: "VAT", rate }];
    }
    case "US_SALES_TAX": {
      const byRegion = profile.config.rates_by_region ?? {};
      const rate = region && byRegion[region] !== undefined ? byRegion[region] : profile.config.default_rate;
      if (rate === undefined) throw new TaxEngineError("rate_missing", `no sales tax rate for ${region ?? "(none)"}`);
      return parseUnits(rate) === ZERO ? [] : [{ code: "SALES_TAX", rate }];
    }
    case "CA_SALES_TAX": {
      const byRegion = profile.config.components_by_region ?? {};
      const comps = region ? byRegion[region] : undefined;
      if (!comps) {
        const rate = profile.config.default_rate;
        if (rate === undefined) throw new TaxEngineError("rate_missing", `no sales tax for ${region ?? "(none)"}`);
        return parseUnits(rate) === ZERO ? [] : [{ code: "GST", rate }];
      }
      return comps.filter((c) => parseUnits(c.rate) !== ZERO);
    }
    case "CUSTOM": {
      const group = line.taxGroup ?? profile.config.default_group;
      const comps = group ? profile.config.groups?.[group] : undefined;
      if (!comps) {
        const rate = profile.config.default_rate;
        if (rate === undefined) throw new TaxEngineError("rate_missing", `no tax group ${group ?? "(none)"}`);
        return parseUnits(rate) === ZERO ? [] : [{ code: "TAX", rate }];
      }
      return comps.filter((c) => parseUnits(c.rate) !== ZERO);
    }
    default:
      throw new TaxEngineError("regime_unsupported", "unsupported tax regime");
  }
}

/**
 * Computes document lines + totals. Exclusive prices: tax per component = round(taxable x rate).
 * Inclusive prices: taxable = round(gross / (1 + rate)), tax = gross - taxable, split across
 * components proportionally with the remainder on the last one (Indian CGST and SGST are always equal).
 */
export function computeDocumentTax(
  profile: TaxProfile,
  ctx: TaxContext,
  lines: readonly TaxLineInput[],
  resolver?: TaxRateResolver
): TaxResult {
  if (lines.length === 0 || lines.length > 200) {
    throw new TaxEngineError("invalid_input", "between 1 and 200 lines required");
  }
  const decimals = currencyMinorUnits(ctx.currency);
  const supply = ctx.supplyType ?? supplyTypeFor(profile, ctx);
  const buyerCountry = (ctx.buyerCountry ?? profile.sellerCountry).toUpperCase();
  const reverseCharge =
    !!ctx.reverseCharge ||
    ((profile.regime === "EU_VAT" || profile.regime === "UK_VAT" || profile.regime === "GCC_VAT") &&
      !!ctx.buyerTaxId &&
      buyerCountry !== profile.sellerCountry.toUpperCase() &&
      supply === "cross_border");

  // Only where a code decides the rate: not for exports, reverse charge, a resolver, or region / group regimes.
  const codesDecide = !reverseCharge && !resolver && supply !== "export" && regimeUsesTaxCodes(profile.regime);
  const unknownTaxCodes: UnknownTaxCode[] = [];

  const out: TaxLineResult[] = [];
  try {
    for (const [index, line] of lines.entries()) {
      if (codesDecide && line.rate === undefined && line.taxCode && rateForCode(profile, line.taxCode) === undefined) {
        unknownTaxCodes.push({ index, taxCode: line.taxCode });
      }
      const qty = parseUnits(line.quantity, 4);
      const price = parseUnits(line.unitPrice, 4);
      const discount = parseUnits(line.discount ?? "0", decimals);
      if (qty <= ZERO || price < ZERO || discount < ZERO) {
        throw new TaxEngineError("invalid_input", "quantity must be positive and amounts non-negative");
      }
      const grossBefore = lineGross(qty, price, decimals);
      if (discount > grossBefore) throw new TaxEngineError("discount_exceeds", "discount exceeds line amount");
      const gross = grossBefore - discount;

      const comps = componentsFor(profile, ctx, line, supply, reverseCharge, resolver);
      for (const c of comps) {
        if (!COMPONENT_CODE.test(c.code)) throw new TaxEngineError("invalid_input", `bad component ${c.code}`);
      }
      const compRates = comps.map((c) => rateUnits(c.rate));
      const totalRate = sumUnits(compRates);

      let taxable: bigint;
      let amounts: bigint[];
      if (profile.pricesIncludeTax && totalRate > ZERO) {
        taxable = extractTaxable(gross, totalRate, decimals);
        let tax = gross - taxable;
        // CGST and SGST are equal by law. An odd minor unit moves between tax and taxable value, towards the exact rate.
        const unit = BigInt(10) ** BigInt(4 - decimals);
        if (profile.regime === "IN_GST" && compRates.length === 2 && compRates[0] === compRates[1] && (tax / unit) % BigInt(2) !== ZERO) {
          const step = tax * parseUnits("100") > taxable * totalRate ? -unit : unit;
          tax += step;
          taxable -= step;
        }
        amounts = compRates.map((r) => shareOf(tax, r, totalRate, decimals));
        // Proportional split rounded per component; the last absorbs the remainder exactly.
        const head = sumUnits(amounts.slice(0, -1));
        amounts[amounts.length - 1] = tax - head;
      } else {
        taxable = gross;
        amounts = compRates.map((r) => percentOf(taxable, r, decimals));
      }
      const tax = sumUnits(amounts);
      out.push({
        quantity: formatUnits(qty),
        unit_price: formatUnits(price),
        discount: formatUnits(discount),
        taxable_value: formatUnits(taxable),
        tax_rate: formatUnits(totalRate),
        tax_amount: formatUnits(tax),
        tax_components: comps.map((c, i) => ({
          code: c.code,
          rate: formatUnits(compRates[i]),
          amount: formatUnits(amounts[i]),
        })),
        line_total: formatUnits(taxable + tax),
      });
    }
  } catch (err) {
    if (err instanceof MoneyError) throw new TaxEngineError("invalid_input", err.message);
    throw err;
  }

  const subtotal = sumUnits(out.map((l) => parseUnits(l.taxable_value)));
  const taxTotal = sumUnits(out.map((l) => parseUnits(l.tax_amount)));
  const discountTotal = sumUnits(out.map((l) => parseUnits(l.discount)));
  const raw = subtotal + taxTotal;
  let rounding = ZERO;
  if (ctx.cashRounding && profile.config.cash_rounding) {
    const step = parseUnits(profile.config.cash_rounding, 4);
    if (step > ZERO && step <= parseUnits("1")) {
      const rounded = ((raw * BigInt(2) + step) / (BigInt(2) * step)) * step; // half up (raw >= 0)
      rounding = rounded - raw;
    }
  }

  return {
    lines: out,
    totals: {
      subtotal: formatUnits(subtotal),
      discount_total: formatUnits(discountTotal),
      tax_total: formatUnits(taxTotal),
      shipping_total: "0",
      rounding_adjustment: formatUnits(rounding),
      grand_total: formatUnits(raw + rounding),
    },
    supplyType: supply,
    reverseCharge,
    breakdown: taxBreakdown(out),
    unknownTaxCodes,
  };
}

/** Tax summary by component + rate (GSTR-1 rate-wise / VAT return boxes). */
export function taxBreakdown(lines: readonly TaxLineResult[]) {
  const map = new Map<string, { code: string; rate: string; taxable: bigint; amount: bigint }>();
  for (const line of lines) {
    for (const c of line.tax_components) {
      const key = `${c.code}|${c.rate}`;
      const row = map.get(key) ?? { code: c.code, rate: c.rate, taxable: ZERO, amount: ZERO };
      row.taxable += parseUnits(line.taxable_value);
      row.amount += parseUnits(c.amount);
      map.set(key, row);
    }
  }
  return [...map.values()]
    .sort((a, b) => (a.code === b.code ? Number(parseUnits(a.rate) - parseUnits(b.rate)) : a.code < b.code ? -1 : 1))
    .map((r) => ({ code: r.code, rate: r.rate, taxable_value: formatUnits(r.taxable), amount: formatUnits(r.amount) }));
}

/**
 * ZATCA (KSA e-invoicing phase 1) QR payload: base64 TLV of seller name, VAT number, timestamp,
 * total with VAT, VAT total. Built at render time from the locked invoice fields.
 */
export function zatcaQrPayload(input: {
  sellerName: string;
  vatNumber: string;
  timestamp: string;
  total: string;
  vatTotal: string;
}): string {
  const encoder = new TextEncoder();
  const fields = [input.sellerName, input.vatNumber, input.timestamp, input.total, input.vatTotal];
  const parts: number[] = [];
  fields.forEach((value, i) => {
    const bytes = encoder.encode(value);
    if (bytes.length > 255) throw new TaxEngineError("invalid_input", "ZATCA field too long");
    parts.push(i + 1, bytes.length, ...bytes);
  });
  let binary = "";
  for (const b of parts) binary += String.fromCharCode(b);
  return btoa(binary);
}
