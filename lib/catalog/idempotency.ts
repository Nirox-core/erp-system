/** Client-generated idempotency keys for stock mutations (matches idempotencyKeySchema). */
export function newIdempotencyKey(prefix = "ui"): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}:${rand}`.slice(0, 120);
}

/** Flip a non-zero decimal quantity string (for compensating adjustments). */
export function negateDecimalQty(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("-")) return trimmed.slice(1) || "0";
  return `-${trimmed}`;
}