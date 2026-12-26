/**
 * Indian financial year (1 April to 31 March) and the yearly prefix reminder. Pure and node-testable; Postgres applies the
 * same rules in app.indian_fy_start and app.rpc_fy_prefixes_confirm.
 */

/** Number series that need a serial number unique within a financial year (CGST rules 46, 53 and 55). */
export const FY_SERIES = ["tax_invoice", "b2b", "pos", "credit_note", "delivery_challan"] as const;
export type FySeriesKey = (typeof FY_SERIES)[number];

/** CGST rule 46(b): a document number has at most 16 characters. */
export const GST_DOCUMENT_NUMBER_MAX = 16;

export type FySeriesState = {
  seriesKey: string;
  prefix: string;
  /** Confirmed for the coming year and waiting for 1 April. */
  pendingPrefix: string | null;
  padding: number;
  nextNumber: string;
  /** Last year confirmed, "FY 2026-27"; null = never. */
  fiscalYear: string | null;
  /** First use of the series: until a year is confirmed, the year it was first used in counts. */
  createdAt: string;
};

export type FyPrefixReminder = {
  needed: boolean;
  /** Year running now. */
  currentFy: string;
  /** Year to confirm: the running one, or the coming one from 15 March. Send it back with confirmFiscalYearPrefixesAction. */
  targetFy: string;
  /** First day of targetFy (YYYY-MM-DD). Changed prefixes take effect then, or at once when it has passed. */
  effectiveFrom: string;
  suggestedPrefixes: Partial<Record<FySeriesKey, string>>;
  unconfirmedSeries: { seriesKey: FySeriesKey; prefix: string; confirmedFy: string }[];
};

function localDate(at: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(at);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: part("year"), month: part("month"), day: part("day") };
}

/** Calendar year in which the financial year containing `at` starts. */
export function indianFyStart(at: Date, timeZone: string): number {
  const { year, month } = localDate(at, timeZone);
  return month >= 4 ? year : year - 1;
}

const twoDigits = (year: number) => String(year % 100).padStart(2, "0");

export function indianFyLabel(startYear: number): string {
  return `FY ${startYear}-${twoDigits(startYear + 1)}`;
}

/** 2026 -> "26-27", the part people put in a prefix. */
const shortFy = (startYear: number) => `${twoDigits(startYear)}-${twoDigits(startYear + 1)}`;

/**
 * Next prefix for a series: a year already in it is replaced (INV/25-26/ -> INV/26-27/), otherwise the year is added.
 * Falls back to shorter forms so the whole number stays within 16 characters.
 */
export function suggestFyPrefix(prefix: string, startYear: number, digits: number): string {
  const next = startYear + 1;
  const replaced = prefix
    .replace(/(?<!\d)20\d{2}([-_/]?)(?:20)?\d{2}(?!\d)/, (m, sep: string) => `${startYear}${sep}${m.length >= 8 ? next : twoDigits(next)}`)
    .replace(/(?<!\d)(\d{2})([-_/]?)(\d{2})(?!\d)/, (m, a: string, sep: string, b: string) =>
      (Number(a) + 1) % 100 === Number(b) ? `${twoDigits(startYear)}${sep}${twoDigits(next)}` : m
    )
    .replace(/(?<!\d)20\d{2}(?!\d)/, `${startYear}`);
  if (replaced !== prefix) return replaced;
  // The year is already the right one.
  if (prefix.includes(shortFy(startYear)) || prefix.includes(`${startYear}`) || prefix.includes(shortFy(startYear).replace("-", ""))) return prefix;
  const base = prefix.replace(/[-_/]+$/, "");
  const fits = (p: string) => p.length + digits <= GST_DOCUMENT_NUMBER_MAX;
  return [`${base}/${shortFy(startYear)}/`, `${base}${shortFy(startYear).replace("-", "")}-`, `${base}${twoDigits(startYear)}-`].find(fits) ?? prefix;
}

/** Null for a workspace outside India. */
export function fyPrefixReminder(
  countryCode: string | null,
  timeZone: string | null,
  series: readonly FySeriesState[],
  now: Date = new Date()
): FyPrefixReminder | null {
  if (countryCode?.trim().toUpperCase() !== "IN") return null;
  const tz = timeZone || "Asia/Kolkata";
  const running = indianFyStart(now, tz);
  const { month, day } = localDate(now, tz);
  const target = month === 3 && day >= 15 ? running + 1 : running;
  const targetFy = indianFyLabel(target);
  const active = series.flatMap((s) => {
    const key = FY_SERIES.find((k) => k === s.seriesKey);
    return key ? [{ ...s, key, confirmedFy: s.fiscalYear ?? indianFyLabel(indianFyStart(new Date(s.createdAt), tz)) }] : [];
  });
  // "FY YYYY-YY" sorts by year.
  const unconfirmed = active.filter((s) => s.confirmedFy < targetFy);
  return {
    needed: unconfirmed.length > 0,
    currentFy: indianFyLabel(running),
    targetFy,
    effectiveFrom: `${target}-04-01`,
    suggestedPrefixes: Object.fromEntries(
      unconfirmed.map((s) => [s.key, suggestFyPrefix(s.prefix, target, Math.max(s.padding, s.nextNumber.length))])
    ),
    unconfirmedSeries: unconfirmed.map((s) => ({ seriesKey: s.key, prefix: s.prefix, confirmedFy: s.confirmedFy })),
  };
}
