/** Units offered in the product form. Labels: catalog.uom.<value>. */
export const UNITS_OF_MEASURE = ["ea", "pair", "box", "pack", "kg", "g", "l", "ml", "m", "set", "doz"] as const;
export type UnitOfMeasure = (typeof UNITS_OF_MEASURE)[number];

/** A saved unit that is not in the list (typed before there was one, or imported): offered as it is, so an edit keeps it. */
export function customUnit(saved: string | null | undefined): string | null {
  return saved && !(UNITS_OF_MEASURE as readonly string[]).includes(saved) ? saved : null;
}
