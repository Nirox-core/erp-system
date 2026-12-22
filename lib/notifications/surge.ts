/**
 * Surge batching (pure). Mirrors app.tg_notifications_fanout():
 *  - an open summary for the event type (window not yet closed) absorbs the new event;
 *  - otherwise, when the un-batched events of that type inside the sliding window (including the
 *    new one) exceed the threshold, a summary opens for `windowSeconds` and every member's still
 *    queued external send is cancelled;
 *  - otherwise the event is delivered on its own.
 * The summary is sent once, when its window closes, with the final count and combined total.
 */
export type SurgeDecision =
  | { action: "deliver" }
  | { action: "open_batch"; members: number; windowEndsAt: number }
  | { action: "join_batch" };

export function surgeDecision(input: {
  now: number;
  windowSeconds: number;
  threshold: number;
  /** Creation times (ms) of earlier un-batched events of this type. */
  recentUnbatched: readonly number[];
  /** End (ms) of the newest open summary for this type, if any. */
  openBatchEndsAt: number | null;
}): SurgeDecision {
  if (input.openBatchEndsAt !== null && input.openBatchEndsAt > input.now) return { action: "join_batch" };
  const since = input.now - input.windowSeconds * 1000;
  const inWindow = input.recentUnbatched.filter((t) => t > since && t <= input.now).length + 1;
  if (inWindow > input.threshold) {
    return { action: "open_batch", members: inWindow, windowEndsAt: input.now + input.windowSeconds * 1000 };
  }
  return { action: "deliver" };
}

export type SurgeReplay = {
  /** Events whose external send stayed individual (sent before a batch absorbed them). */
  individual: number;
  batches: { opensAt: number; endsAt: number; count: number }[];
};

/** Replays a stream of event times (ms, ascending) through surgeDecision. */
export function replaySurge(times: readonly number[], opts: { windowSeconds: number; threshold: number }): SurgeReplay {
  const batches: SurgeReplay["batches"] = [];
  const unbatched: number[] = [];
  for (const now of times) {
    const open = batches.at(-1);
    const d = surgeDecision({
      now,
      windowSeconds: opts.windowSeconds,
      threshold: opts.threshold,
      recentUnbatched: unbatched,
      openBatchEndsAt: open ? open.endsAt : null,
    });
    if (d.action === "join_batch" && open) {
      open.count += 1;
    } else if (d.action === "open_batch") {
      const since = now - opts.windowSeconds * 1000;
      // Members already inside the window move into the summary.
      for (let i = unbatched.length - 1; i >= 0; i -= 1) if (unbatched[i] > since) unbatched.splice(i, 1);
      batches.push({ opensAt: now, endsAt: d.windowEndsAt, count: d.members });
    } else {
      unbatched.push(now);
    }
  }
  return { individual: unbatched.length, batches };
}

/** Combined total per currency from decimal strings (no float arithmetic: scaled bigint). */
const SCALE = BigInt(10000);
const ZERO = BigInt(0);

export function sumByCurrency(rows: readonly { amount?: unknown; currency?: unknown }[]): Record<string, string> {
  const totals = new Map<string, bigint>();
  for (const r of rows) {
    if (typeof r.currency !== "string" || !/^[A-Z]{3}$/.test(r.currency)) continue;
    if (typeof r.amount !== "string" || !/^-?\d{1,14}(\.\d{1,4})?$/.test(r.amount)) continue;
    const neg = r.amount.startsWith("-");
    const [whole, frac = ""] = r.amount.replace("-", "").split(".");
    const scaled = BigInt(whole) * SCALE + BigInt((frac + "0000").slice(0, 4));
    totals.set(r.currency, (totals.get(r.currency) ?? ZERO) + (neg ? -scaled : scaled));
  }
  const out: Record<string, string> = {};
  for (const [cur, v] of totals) {
    const neg = v < ZERO;
    const abs = neg ? -v : v;
    out[cur] = `${neg ? "-" : ""}${abs / SCALE}.${(abs % SCALE).toString().padStart(4, "0")}`;
  }
  return out;
}
