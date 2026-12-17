/**
 * Drizzle's `execute()` over postgres-js returns timestamptz as strings, while the raw
 * postgres-js client returns Date objects. Normalize both to ISO-8601 (or null).
 */
export type DbTimestamp = Date | string;

export function toIso(value: DbTimestamp): string;
export function toIso(value: DbTimestamp | null): string | null;
export function toIso(value: DbTimestamp | null): string | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid timestamp from database: ${String(value)}`);
  return date.toISOString();
}
