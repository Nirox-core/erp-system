/**
 * Bounded in-memory fixed-window limiter for anonymous routes. Per server instance: a multi-instance
 * deployment also needs an edge limit (docs/carry-forward.md). Pure, node-testable.
 */
export type RateLimiter = { take: (key: string, now?: number) => boolean };

export function createRateLimiter(opts: { max: number; windowMs?: number; maxKeys?: number }): RateLimiter {
  const windowMs = opts.windowMs ?? 60_000;
  const maxKeys = opts.maxKeys ?? 10_000;
  const hits = new Map<string, { start: number; count: number }>();
  return {
    take(key, now = Date.now()) {
      const entry = hits.get(key);
      if (entry && now - entry.start < windowMs) {
        entry.count += 1;
        return entry.count <= opts.max;
      }
      hits.delete(key);
      hits.set(key, { start: now, count: 1 });
      if (hits.size > maxKeys) {
        const oldest = hits.keys().next().value;
        if (oldest !== undefined) hits.delete(oldest);
      }
      return true;
    },
  };
}
