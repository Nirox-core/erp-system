/** Wall-clock time of an instant in a time zone, as if it were UTC (ms). */
function wallClock(instant: number, timeZone: string): number {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(format.formatToParts(instant).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second);
}

/** Instant of a wall-clock time ("2026-04-01T09:30" or with seconds) in a time zone; null when it is no date. */
export function zonedToIso(local: string, timeZone: string): string | null {
  const wanted = Date.parse(`${local}Z`);
  if (Number.isNaN(wanted)) return null;
  // Second pass settles days where the offset changes (daylight saving).
  const first = wanted - (wallClock(wanted, timeZone) - wanted);
  return new Date(wanted - (wallClock(first, timeZone) - first)).toISOString();
}

/** Value for <input type="datetime-local"> ("2026-04-01T09:30"); empty when there is no valid instant. */
export function isoToZonedInput(iso: string | null, timeZone: string): string {
  const instant = iso ? Math.floor(Date.parse(iso) / 1000) * 1000 : NaN;
  return Number.isNaN(instant) ? "" : new Date(wallClock(instant, timeZone)).toISOString().slice(0, 16);
}

/**
 * The instant a calendar day ends (23:59:59) in the workspace time zone, so a date picked in any
 * browser is stored and shown to the buyer as that same day. Pure, node-testable.
 */
export function endOfDayIso(day: string, timeZone: string): string {
  const iso = zonedToIso(`${day}T23:59:59`, timeZone);
  if (!iso) throw new RangeError("Invalid time value");
  return iso;
}
