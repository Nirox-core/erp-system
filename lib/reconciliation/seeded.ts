/** Deterministic pseudo-random integers for sandbox data (FNV-1a). Not for anything secret. */
export function seededInt(seed: string, max: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193) >>> 0;
  // Final avalanche so seeds differing only in the last character spread out.
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) % max;
}
