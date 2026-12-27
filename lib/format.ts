/**
 * Locale/currency-aware formatting. Currency always comes from the tenant (base_currency) or
 * the record itself — never hardcoded. Amounts arrive as NUMERIC decimal strings from SQL and
 * are converted only for display (no arithmetic on money in JS).
 */
export function formatMoney(
  amount: string | number | null | undefined,
  currency: string | null | undefined,
  locale = "en",
  options: { compact?: boolean } = {}
): string {
  if (amount === null || amount === undefined || amount === "") return "—";
  const value = typeof amount === "number" ? amount : Number(amount);
  if (!Number.isFinite(value)) return "—";
  if (!currency) {
    return new Intl.NumberFormat(locale, {
      maximumFractionDigits: 2,
      notation: options.compact ? "compact" : "standard",
    }).format(value);
  }
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    notation: options.compact ? "compact" : "standard",
    maximumFractionDigits: options.compact ? 1 : 2,
  }).format(value);
}

/** Integer minor units (e.g. 149900) -> formatted major amount using the currency's exponent. */
export function formatMinorUnits(minor: number | null, currency: string | null, locale = "en"): string {
  if (minor === null || !currency) return "—";
  const digits = new Intl.NumberFormat(locale, { style: "currency", currency }).resolvedOptions()
    .maximumFractionDigits ?? 2;
  return formatMoney(minor / 10 ** digits, currency, locale);
}

export function formatNumber(value: number | string | null | undefined, locale = "en"): string {
  if (value === null || value === undefined || value === "") return "—";
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? new Intl.NumberFormat(locale).format(n) : "—";
}

/** A change: "+5", "-2", "0". */
export function formatSignedNumber(value: string, locale = "en"): string {
  const n = Number(value);
  return Number.isFinite(n) ? new Intl.NumberFormat(locale, { signDisplay: "exceptZero" }).format(n) : "—";
}

export function formatDateTime(iso: string | null, locale = "en", timeZone?: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone }).format(date);
}

export function formatDate(iso: string | null, locale = "en", timeZone?: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone }).format(date);
}

/** Relative time ("4 min ago") computed against a caller-supplied `now` for hydration safety. */
export function formatRelative(iso: string | null, nowMs: number, locale = "en"): string {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "—";
  const diffSec = Math.round((then - nowMs) / 1000);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const abs = Math.abs(diffSec);
  if (abs < 60) return rtf.format(diffSec, "second");
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), "hour");
  return rtf.format(Math.round(diffSec / 86400), "day");
}
