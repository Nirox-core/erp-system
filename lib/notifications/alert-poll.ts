import type { NotificationDTO } from "./dto";

export const ALERT_POLL_MS = 60_000;
/** How far behind the cursor every poll looks again, for alerts that committed out of `seq` order. */
export const ALERT_POLL_OVERLAP = 100;
/** Must be larger than the overlap, or a busy minute could never move the cursor forward. */
export const ALERT_POLL_LIMIT = 150;

export type AlertPollBody = {
  /** Ascending by `seq`, role-filtered by the server. */
  items: NotificationDTO[];
  unreadCount: number;
  latestSeq: number;
  /** The answer was cut at the limit: ask again straight away. */
  more: boolean;
};

export function alertPollUrl(after: number): string {
  return `/api/notifications/poll?after=${Number.isSafeInteger(after) && after > 0 ? after : 0}`;
}

export type PollOutcome = "ok" | "signed_out" | "stopped" | "error";

/** 204: a support session that ended. 403: the role lost its alerts. Neither comes back by asking again. */
export function classifyPollStatus(status: number): PollOutcome {
  if (status === 200) return "ok";
  if (status === 401) return "signed_out";
  if (status === 204 || status === 403) return "stopped";
  return "error";
}

/**
 * Decides which polled alerts are new to this tab. A surge summary is sent again with the same id and a new
 * `seq`, so an alert is known by both.
 */
export class AlertTracker {
  private readonly seen = new Map<string, number>();
  private primed = false;
  private position: number;

  constructor(position: number, items: readonly NotificationDTO[]) {
    this.position = position;
    this.remember(items);
  }

  get cursor(): number {
    return this.position;
  }

  /** The page rendered a newer list (newest first). Returns the unread alerts it brought, oldest first. */
  adopt(position: number, items: readonly NotificationDTO[]): NotificationDTO[] {
    const fresh = items.filter((n) => n.seq > this.position && !n.read && !this.seen.has(keyOf(n))).toReversed();
    this.position = Math.max(this.position, position);
    this.remember(items);
    return fresh;
  }

  accept(body: AlertPollBody): NotificationDTO[] {
    const start = this.position;
    // First answer: older alerts that the rendered list left out are history, not news.
    const fresh = body.items.filter((n) => !this.seen.has(keyOf(n)) && (this.primed || n.seq > start));
    this.primed = true;
    this.remember(body.items);
    const last = body.items.at(-1)?.seq ?? 0;
    this.position = Math.max(this.position, last, body.more ? 0 : body.latestSeq);
    for (const [key, seq] of this.seen) if (seq <= this.position - ALERT_POLL_OVERLAP) this.seen.delete(key);
    return fresh;
  }

  private remember(items: readonly NotificationDTO[]): void {
    for (const n of items) this.seen.set(keyOf(n), n.seq);
  }
}

function keyOf(n: NotificationDTO): string {
  return `${n.id}:${n.seq}`;
}
