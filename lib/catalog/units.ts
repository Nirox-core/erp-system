/**
 * Weight / dimension conversion on decimal strings with BigInt fixed-point math (never JS floats).
 * Canonical storage is kg / cm as NUMERIC(12,4); inputs and outputs are decimal strings with
 * up to 4 fractional digits, rounded half-up. Pure and client-safe (no server imports).
 */

export const WEIGHT_UNITS = ["kg", "lb"] as const;
export const DIMENSION_UNITS = ["cm", "in"] as const;
export type WeightUnit = (typeof WEIGHT_UNITS)[number];
export type DimensionUnit = (typeof DIMENSION_UNITS)[number];

const SCALE = 4;
const ZERO = BigInt(0);
const TWO = BigInt(2);
const SCALE_FACTOR = BigInt(10) ** BigInt(SCALE);
/** Non-negative decimal, at most 12 integer digits and 4 fractional digits. */
const DECIMAL = /^(\d{1,12})(?:\.(\d{1,4}))?$/;

// Exact definitions: 1 lb = 0.45359237 kg, 1 in = 2.54 cm.
const LB_IN_KG = BigInt(45359237); // scaled by 1e8
const LB_SCALE = BigInt(100000000);
const IN_IN_CM = BigInt(254); // scaled by 1e2
const IN_SCALE = BigInt(100);

export class UnitConversionError extends Error {
  constructor(value: string) {
    super(`Not a non-negative decimal with at most 4 fractional digits: ${value}`);
    this.name = "UnitConversionError";
  }
}

function toScaled(value: string): bigint {
  const match = DECIMAL.exec(value.trim());
  if (!match) throw new UnitConversionError(value);
  const whole = match[1] ?? "0";
  const frac = (match[2] ?? "").padEnd(SCALE, "0");
  return BigInt(whole) * SCALE_FACTOR + BigInt(frac);
}

function fromScaled(value: bigint): string {
  const whole = value / SCALE_FACTOR;
  const frac = (value % SCALE_FACTOR).toString().padStart(SCALE, "0");
  return `${whole.toString()}.${frac}`;
}

/** Round-half-up division for non-negative operands. */
function divRound(numerator: bigint, denominator: bigint): bigint {
  if (numerator < ZERO || denominator <= ZERO) throw new RangeError("divRound expects non-negative operands");
  return (numerator * TWO + denominator) / (denominator * TWO);
}

export function normalizeDecimal(value: string): string {
  return fromScaled(toScaled(value));
}

export function lbToKg(lb: string): string {
  return fromScaled(divRound(toScaled(lb) * LB_IN_KG, LB_SCALE));
}

export function kgToLb(kg: string): string {
  return fromScaled(divRound(toScaled(kg) * LB_SCALE, LB_IN_KG));
}

export function inToCm(inches: string): string {
  return fromScaled(divRound(toScaled(inches) * IN_IN_CM, IN_SCALE));
}

export function cmToIn(cm: string): string {
  return fromScaled(divRound(toScaled(cm) * IN_SCALE, IN_IN_CM));
}

/** Input in the user's unit -> canonical kg. */
export function toKg(value: string, unit: WeightUnit): string {
  return unit === "kg" ? normalizeDecimal(value) : lbToKg(value);
}

/** Input in the user's unit -> canonical cm. */
export function toCm(value: string, unit: DimensionUnit): string {
  return unit === "cm" ? normalizeDecimal(value) : inToCm(value);
}

/** Canonical kg -> display unit. */
export function fromKg(kg: string, unit: WeightUnit): string {
  return unit === "kg" ? normalizeDecimal(kg) : kgToLb(kg);
}

/** Canonical cm -> display unit. */
export function fromCm(cm: string, unit: DimensionUnit): string {
  return unit === "cm" ? normalizeDecimal(cm) : cmToIn(cm);
}
