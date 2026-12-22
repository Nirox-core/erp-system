/**
 * Quiet hours in the tenant's IANA time zone (pure). Mirrors app.notify_quiet_end():
 * returns when the quiet window that contains `now` ends, or null when `now` is outside it.
 * Overnight windows (start > end, e.g. 22:00 -> 07:00) span midnight in local wall-clock time.
 */
const HM = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

export function parseClock(value: string): number | null {
  const m = HM.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0);
}

/** Unknown / malformed zones fall back to UTC (same as app.notify_safe_tz). */
export function safeTimeZone(tz: string | null | undefined): string {
  if (!tz || !/^[A-Za-z]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz)) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    // RangeError: not an IANA zone this runtime knows.
    return "UTC";
  }
}

type WallClock = { year: number; month: number; day: number; hour: number; minute: number; second: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function wallClock(at: Date, tz: string): WallClock {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(at)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

function offsetMs(utcMs: number, tz: string): number {
  const w = wallClock(new Date(utcMs), tz);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(utcMs / 1000) * 1000;
}

/** Local wall-clock time in `tz` -> UTC instant (two-pass offset; DST-aware). */
export function zonedTimeToUtc(year: number, month: number, day: number, secondsOfDay: number, tz: string): Date {
  const wall = Date.UTC(year, month - 1, day) + secondsOfDay * 1000;
  let guess = wall - offsetMs(wall, tz);
  const second = offsetMs(guess, tz);
  if (second !== offsetMs(wall, tz)) guess = wall - second;
  return new Date(guess);
}

export function quietHoursEnd(now: Date, timeZone: string | null | undefined, start: string, end: string): Date | null {
  const s = parseClock(start);
  const e = parseClock(end);
  if (s === null || e === null || s === e) return null;
  const tz = safeTimeZone(timeZone);
  const w = wallClock(now, tz);
  const t = w.hour * 3600 + w.minute * 60 + w.second;
  let dayOffset: number;
  if (s < e) {
    if (t >= s && t < e) dayOffset = 0;
    else return null;
  } else if (t >= s) {
    dayOffset = 1;
  } else if (t < e) {
    dayOffset = 0;
  } else {
    return null;
  }
  const date = new Date(Date.UTC(w.year, w.month - 1, w.day + dayOffset));
  return zonedTimeToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), e, tz);
}

/** When an external send may go out: now, or the end of the quiet window. */
export function deliverAfter(input: {
  now: Date;
  timeZone: string | null | undefined;
  quiet: { enabled: boolean; start: string | null; end: string | null; allowCritical: boolean };
  severity: "info" | "warning" | "critical";
  bypassQuietHours: boolean;
}): { at: Date; deferred: boolean } {
  const { quiet } = input;
  if (!quiet.enabled || !quiet.start || !quiet.end || input.bypassQuietHours || (input.severity === "critical" && quiet.allowCritical)) {
    return { at: input.now, deferred: false };
  }
  const endsAt = quietHoursEnd(input.now, input.timeZone, quiet.start, quiet.end);
  return endsAt ? { at: endsAt, deferred: true } : { at: input.now, deferred: false };
}
