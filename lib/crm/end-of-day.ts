/**
 * The instant a calendar day ends (23:59:59) in the workspace time zone, so a date picked in any
 * browser is stored and shown to the buyer as that same day. Pure, node-testable.
 */
export function endOfDayIso(day: string, timeZone: string): string {
  const wanted = Date.parse(`${day}T23:59:59Z`);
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
  const offsetAt = (instant: number) => {
    const p = Object.fromEntries(format.formatToParts(instant).map((part) => [part.type, Number(part.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second) - instant;
  };
  // Second pass settles days where the offset changes (daylight saving).
  const first = wanted - offsetAt(wanted);
  return new Date(wanted - offsetAt(first)).toISOString();
}
