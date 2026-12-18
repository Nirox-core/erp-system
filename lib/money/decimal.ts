/**
 * Exact money / quantity arithmetic on BigInt fixed point (no JS float anywhere).
 *
 * Values are bigint "units" at SCALE = 4 decimals, matching NUMERIC(14,4) storage. Rounding is
 * half away from zero, which is what PostgreSQL round(numeric, n) does, so a total computed here
 * equals the one the database re-verifies. Pure module: safe in client components and node:test.
 */
export const SCALE = 4;
const TEN = BigInt(10);
const ZERO = BigInt(0);
const ONE = BigInt(1);
const TWO = BigInt(2);
export const FACTOR = TEN ** BigInt(SCALE);

const PLAIN = /^(-)?(\d{1,18})(?:\.(\d{1,10}))?$/;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

/** Integer division rounded half away from zero (d > 0 or d < 0). */
export function divRound(n: bigint, d: bigint): bigint {
  if (d === ZERO) throw new MoneyError("division by zero");
  const negative = (n < ZERO) !== (d < ZERO);
  const an = n < ZERO ? -n : n;
  const ad = d < ZERO ? -d : d;
  const q = (an * TWO + ad) / (ad * TWO);
  return negative ? -q : q;
}

/**
 * Parses a plain decimal string into scale-4 units. More than `maxDecimals` fractional digits is an
 * error (never silently truncated): callers decide the precision their field allows.
 */
export function parseUnits(value: string, maxDecimals = SCALE): bigint {
  const m = PLAIN.exec(value.trim());
  if (!m) throw new MoneyError(`Not a plain decimal: ${value.slice(0, 40)}`);
  const [, sign, whole, frac = ""] = m;
  if (frac.replace(/0+$/, "").length > Math.min(maxDecimals, SCALE)) {
    throw new MoneyError(`Too many decimals: ${value.slice(0, 40)}`);
  }
  const fraction = (frac + "0".repeat(SCALE)).slice(0, SCALE);
  const units = BigInt(whole) * FACTOR + BigInt(fraction);
  return sign ? -units : units;
}

export function isPlainDecimal(value: unknown, maxDecimals = SCALE): value is string {
  if (typeof value !== "string") return false;
  try {
    parseUnits(value, maxDecimals);
    return true;
  } catch {
    // Not a decimal: the boolean answer is the result.
    return false;
  }
}

/** Units -> canonical string with exactly `decimals` fraction digits (default: trimmed). */
export function formatUnits(units: bigint, decimals?: number): string {
  const negative = units < ZERO;
  const abs = negative ? -units : units;
  const whole = abs / FACTOR;
  let frac = (abs % FACTOR).toString().padStart(SCALE, "0");
  if (decimals === undefined) {
    frac = frac.replace(/0+$/, "");
  } else {
    frac = decimals <= SCALE ? frac.slice(0, decimals) : frac.padEnd(decimals, "0");
  }
  const sign = negative && (whole !== ZERO || /[1-9]/.test(frac)) ? "-" : "";
  return `${sign}${whole.toString()}${frac ? `.${frac}` : ""}`;
}

/** ISO 4217 minor units (mirrors app.currency_minor_units in SQL). */
const ZERO_DECIMAL = new Set([
  "JPY", "KRW", "VND", "CLP", "ISK", "UGX", "XAF", "XOF", "PYG", "RWF", "KMF", "GNF", "DJF", "VUV", "XPF",
]);
const THREE_DECIMAL = new Set(["BHD", "KWD", "OMR", "JOD", "TND", "IQD", "LYD"]);

export function currencyMinorUnits(currency: string): number {
  const code = currency.toUpperCase();
  if (ZERO_DECIMAL.has(code)) return 0;
  if (THREE_DECIMAL.has(code)) return 3;
  return 2;
}

/** Rounds scale-4 units to `decimals` (0..4), half away from zero; result stays in scale-4 units. */
export function roundUnits(units: bigint, decimals: number): bigint {
  if (decimals >= SCALE) return units;
  const step = TEN ** BigInt(SCALE - decimals);
  return divRound(units, step) * step;
}

export function roundToCurrency(units: bigint, currency: string): bigint {
  return roundUnits(units, currencyMinorUnits(currency));
}

/** True when the value has no more decimals than the currency allows. */
export function isCurrencyExact(units: bigint, currency: string): boolean {
  return roundToCurrency(units, currency) === units;
}

/** Smallest representable amount of the currency, in scale-4 units. */
export function currencyUnit(currency: string): bigint {
  return TEN ** BigInt(SCALE - currencyMinorUnits(currency));
}

/** (a * b) for two scale-4 values, rounded once to `decimals` (default 4). */
export function mulUnits(a: bigint, b: bigint, decimals = SCALE): bigint {
  return roundExact(a * b, FACTOR, decimals);
}

/** a * b / FACTOR rounded once (no double rounding) to `decimals`. */
function roundExact(numerator: bigint, denominator: bigint, decimals: number): bigint {
  const step = TEN ** BigInt(SCALE - Math.min(decimals, SCALE));
  return divRound(numerator, denominator * step) * step;
}

/** amount * rate% (both scale 4), rounded once to `decimals`. */
export function percentOf(amount: bigint, ratePct: bigint, decimals: number): bigint {
  // amount[u4] * rate[u4] / (100 * 10^4) -> u4
  return roundExact(amount * ratePct, FACTOR * BigInt(100), decimals);
}

/** amount * part / whole (proportional share), rounded once to `decimals`. */
export function shareOf(amount: bigint, part: bigint, whole: bigint, decimals: number): bigint {
  return roundExact(amount * part, whole, decimals);
}

/** gross / (1 + rate%) rounded once to `decimals` (tax-inclusive extraction). */
export function extractTaxable(gross: bigint, ratePct: bigint, decimals: number): bigint {
  // gross * 100 / (100 + rate) with rate in u4: gross * 100*10^4 / (100*10^4 + rate)
  const hundred = BigInt(100) * FACTOR;
  return roundExact(gross * hundred, hundred + ratePct, decimals);
}

/** qty[u4] * price[u4] -> u4, rounded once to `decimals`. */
export function lineGross(quantity: bigint, unitPrice: bigint, decimals: number): bigint {
  return roundExact(quantity * unitPrice, FACTOR, decimals);
}

/** value[u4] * rate (rate given as scale-10 integer, e.g. FX) rounded once to `decimals`. */
export function convert(units: bigint, rateScaled10: bigint, decimals: number): bigint {
  return roundExact(units * rateScaled10, TEN ** BigInt(10), decimals);
}

/** Parses an FX rate (up to 10 decimals) into a scale-10 integer. */
export function parseRate10(value: string): bigint {
  const m = /^(\d{1,10})(?:\.(\d{1,10}))?$/.exec(value.trim());
  if (!m) throw new MoneyError(`Not a rate: ${value.slice(0, 40)}`);
  const [, whole, frac = ""] = m;
  const rate = BigInt(whole) * TEN ** BigInt(10) + BigInt(frac.padEnd(10, "0"));
  if (rate <= ZERO) throw new MoneyError("rate must be positive");
  return rate;
}

export function sumUnits(values: readonly bigint[]): bigint {
  return values.reduce((acc, v) => acc + v, ZERO);
}

export function absUnits(v: bigint): bigint {
  return v < ZERO ? -v : v;
}

export const UNITS = { ZERO, ONE, FACTOR } as const;
