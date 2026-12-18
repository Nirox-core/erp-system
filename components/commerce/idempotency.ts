/** One key per open sheet. A retry reuses it; success mints a new one. */
export function newIdempotencyKey(): string {
  return crypto.randomUUID().replace(/-/g, "");
}
