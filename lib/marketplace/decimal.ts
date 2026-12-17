/**
 * Exact decimal helpers for NUMERIC(14,4) strings (scale 4, BigInt). No float arithmetic.
 * Pure module: safe in client components, the worker, and node:test.
 */
const SCALE = 4;
const FACTOR = BigInt(10) ** BigInt(SCALE);
const DECIMAL = /^(-)?(\d+)(?:\.(\d+))?$/;

export class DecimalParseError extends Error {
  constructor(value: string) {
    super(`Not a plain decimal: ${value.slice(0, 40)}`);
    this.name = "DecimalParseError";
  }
}

/** "12.5" -> 125000n. Digits past the 4th decimal are truncated toward zero. */
export function toScaled(value: string): bigint {
  const m = DECIMAL.exec(value.trim());
  if (!m) throw new DecimalParseError(value);
  const [, sign, whole, frac = ""] = m;
  const fraction = (frac + "0".repeat(SCALE)).slice(0, SCALE);
  const scaled = BigInt(whole) * FACTOR + BigInt(fraction);
  return sign ? -scaled : scaled;
}

export function isDecimal(value: unknown): value is string {
  return typeof value === "string" && DECIMAL.test(value.trim());
}

/** Whole units, rounded down; negative values clamp to 0. */
export function floorUnits(scaled: bigint): bigint {
  return scaled <= BigInt(0) ? BigInt(0) : scaled / FACTOR;
}

export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const x = toScaled(a);
  const y = toScaled(b);
  return x === y ? 0 : x < y ? -1 : 1;
}

/** Scaled -> canonical "123.4500"-free string ("123.45"). */
export function fromScaled(scaled: bigint): string {
  const negative = scaled < BigInt(0);
  const abs = negative ? -scaled : scaled;
  const whole = abs / FACTOR;
  const frac = (abs % FACTOR).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toString()}${frac ? `.${frac}` : ""}`;
}
