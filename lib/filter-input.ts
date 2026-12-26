import type { z } from "zod";

/**
 * Raw URL filters for a schema whose fields all end in `.catch()`: any value is accepted and a bad one
 * falls back to the default when the schema parses it. Zod 4 types `.catch()` input as the inner type.
 */
export type FilterInput<S extends z.ZodType> = { [K in keyof z.input<S>]?: unknown };

export type RawSearchParams = Record<string, string | string[] | undefined>;

/** `?a=1&a=2` → the first one; an empty value counts as absent. */
export function firstValues(raw: RawSearchParams): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, (Array.isArray(value) ? value[0] : value) || undefined]));
}
