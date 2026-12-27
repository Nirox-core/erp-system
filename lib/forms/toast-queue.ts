/** Rules of the pop-up messages, without React or the DOM (components/ui/toaster.tsx draws them). */
export const TOAST_LIMIT = 5;
export const TOAST_MS = 5_000;

export type ToastTone = "error" | "success";
/** `more` = this item stands for that many further wrong fields. */
export type ToastItem = { id: number; tone: ToastTone; message: string; more: number; groupKey: string | null };
/** One save (or one event): its messages in form order. `groupKey` = the form they belong to. */
export type ToastBatch = { messages: readonly string[]; tone: ToastTone; groupKey?: string | null };

/** Newest batch on top. A batch replaces what its form showed before; the overflow of a batch becomes its last item. */
export function addToasts(list: readonly ToastItem[], batch: ToastBatch, nextId: () => number): ToastItem[] {
  const groupKey = batch.groupKey ?? null;
  const others = groupKey === null ? list : list.filter((item) => item.groupKey !== groupKey);
  const fits = batch.messages.length <= TOAST_LIMIT;
  const shown = fits ? batch.messages : batch.messages.slice(0, TOAST_LIMIT - 1);
  const items: ToastItem[] = shown.map((message) => ({ id: nextId(), tone: batch.tone, message, more: 0, groupKey }));
  if (!fits) items.push({ id: nextId(), tone: batch.tone, message: "", more: batch.messages.length - shown.length, groupKey });
  return [...items, ...others].slice(0, TOAST_LIMIT);
}

/** The form was corrected or closed: its error pop-ups go, its "Saved" stays. */
export function dropGroupErrors(list: readonly ToastItem[], groupKey: string): ToastItem[] {
  return list.filter((item) => item.groupKey !== groupKey || item.tone !== "error");
}

export type ToastTimer = { pause: () => void; resume: () => void; cancel: () => void };

/** Counts down only while it is not paused; a resumed timer goes on with the time that was left. */
export function createToastTimer(ms: number, onDone: () => void, now: () => number = Date.now): ToastTimer {
  let left = ms;
  let startedAt = 0;
  let handle: ReturnType<typeof setTimeout> | null = null;
  const pause = () => {
    if (handle === null) return;
    clearTimeout(handle);
    handle = null;
    left = Math.max(0, left - (now() - startedAt));
  };
  const resume = () => {
    if (handle !== null) return;
    startedAt = now();
    handle = setTimeout(onDone, left);
  };
  resume();
  return { pause, resume, cancel: pause };
}

type Span = { top: number; bottom: number };
const GAP = 8;

/**
 * How far above its normal place the stack must sit so that it covers no Save / Cancel row. `bottom` is the lower edge of
 * the stack at its normal place. If there is no such place, it clears the lowest row (the sticky footer) only.
 */
export function toastLift({ bottom, height, obstacles }: { bottom: number; height: number; obstacles: readonly Span[] }): number {
  const rows = obstacles.filter((o) => o.bottom > o.top).sort((a, b) => b.bottom - a.bottom);
  let edge = bottom;
  let first: number | null = null;
  for (const row of rows) {
    if (row.top >= edge || row.bottom <= edge - height) continue;
    const above = row.top - GAP;
    if (above - height < 0) break;
    edge = above;
    first ??= above;
  }
  const free = !rows.some((row) => row.top < edge && row.bottom > edge - height);
  return Math.max(0, bottom - (free ? edge : (first ?? bottom)));
}
