import { NextResponse } from "next/server";

import { guardTenantAction } from "@/lib/auth/guards";
import { withVerifiedTenant } from "@/lib/db";
import { mapDbError } from "@/lib/db/errors";
import { selectAfter, selectLatestSeq, selectUnreadCount } from "@/lib/notifications/queries";
import { streamQuerySchema } from "@/lib/notifications/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Live alerts over Server-Sent Events.
 *
 * Pool safety (Supavisor :6543, small pool): no transaction or connection is held across the
 * stream. Each poll is one short withVerifiedTenant() transaction (context set from the access
 * token, `seq > cursor` read, unread count) that returns its connection before the next timer.
 * That same call re-verifies the session every poll inside Postgres (token, live session,
 * membership, current role), so a sign-out, removal or demotion takes effect within one poll:
 * the stream sends `event: session_expired` and closes; the client reconnects with fresh cookies.
 *
 * Wire format:
 *   retry: 5000
 *   event: ready         data: {"latestSeq":N,"unreadCount":N}
 *   event: notification  id: <seq>  data: NotificationDTO (role-filtered payload)
 *   event: unread        data: {"count":N}            (after a batch of notifications)
 *   event: ping          data: {"t":<epoch ms>}       (every 25 s, keeps proxies open)
 *   event: session_expired / event: error  data: {"reason":"..."}  then the stream closes.
 * Resume with `Last-Event-ID` (sent automatically by EventSource) or `?after=<seq>`.
 */
const POLL_MS = 5_000;
const PING_MS = 25_000;
const MAX_LIFETIME_MS = 15 * 60_000;
const MAX_STREAMS_PER_USER = 4;
const MAX_CONSECUTIVE_ERRORS = 3;

const NO_STORE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
const openStreams = new Map<string, number>();

function frame(event: string, data: unknown, id?: number): string {
  return `${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function GET(request: Request): Promise<Response> {
  const guard = await guardTenantAction("alerts.view", "api.notifications.stream");
  if (!guard.ok) {
    const status = guard.failure.error === "session_invalid" ? 401 : 403;
    return NextResponse.json({ error: guard.failure.error }, { status, headers: NO_STORE });
  }
  const { accessToken, tenantId, userId } = guard.session;

  const url = new URL(request.url);
  const query = streamQuerySchema.safeParse({ after: request.headers.get("last-event-id") ?? url.searchParams.get("after") ?? undefined });
  if (!query.success) return NextResponse.json({ error: "invalid_input" }, { status: 400, headers: NO_STORE });

  const key = `${tenantId}:${userId}`;
  const open = openStreams.get(key) ?? 0;
  if (open >= MAX_STREAMS_PER_USER) return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { ...NO_STORE, "retry-after": "30" } });

  // Initial cursor: the caller's resume point, or "now" (no backlog replay on a fresh connect).
  let cursor: number;
  let unread: number;
  try {
    const init = await withVerifiedTenant(accessToken, tenantId, async (tx) => ({
      latest: await selectLatestSeq(tx),
      unread: await selectUnreadCount(tx),
    }));
    cursor = query.data.after !== undefined ? Math.min(query.data.after, init.latest) : init.latest;
    unread = init.unread;
  } catch (err) {
    const code = mapDbError(err);
    if (code === "session_invalid" || code === "forbidden") return NextResponse.json({ error: code }, { status: code === "forbidden" ? 403 : 401, headers: NO_STORE });
    console.error("[notifications-stream] initial read failed", err instanceof Error ? err.name : typeof err);
    return NextResponse.json({ error: "unexpected" }, { status: 503, headers: NO_STORE });
  }

  openStreams.set(key, open + 1);
  const encoder = new TextEncoder();
  const startedAt = Date.now();
  let finished = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  const release = () => {
    if (finished) return;
    finished = true;
    if (pollTimer) clearTimeout(pollTimer);
    if (pingTimer) clearInterval(pingTimer);
    const n = (openStreams.get(key) ?? 1) - 1;
    if (n <= 0) openStreams.delete(key);
    else openStreams.set(key, n);
  };

  const send = (chunk: string) => {
    if (!finished && controllerRef) controllerRef.enqueue(encoder.encode(chunk));
  };

  const end = (event?: string, reason?: string) => {
    if (finished) return;
    if (event) send(frame(event, { reason }));
    const controller = controllerRef;
    release();
    controller?.close();
  };

  let errors = 0;
  const poll = async () => {
    pollTimer = null;
    if (finished) return;
    if (Date.now() - startedAt > MAX_LIFETIME_MS) return end("error", "max_lifetime");
    try {
      const result = await withVerifiedTenant(accessToken, tenantId, async (tx) => {
        const items = await selectAfter(tx, cursor, 50);
        return { items, unread: items.length > 0 ? await selectUnreadCount(tx) : null };
      });
      errors = 0;
      if (finished) return;
      for (const item of result.items) {
        cursor = Math.max(cursor, item.seq);
        send(frame("notification", item, item.seq));
      }
      if (result.unread !== null && result.unread !== unread) {
        unread = result.unread;
        send(frame("unread", { count: unread }));
      }
    } catch (err) {
      const code = mapDbError(err);
      if (code === "session_invalid" || code === "forbidden") return end("session_expired", code);
      errors += 1;
      console.error(`[notifications-stream] poll failed (${errors}/${MAX_CONSECUTIVE_ERRORS})`, err instanceof Error ? err.name : typeof err);
      if (errors >= MAX_CONSECUTIVE_ERRORS) return end("error", "unavailable");
    }
    if (!finished) pollTimer = setTimeout(() => void poll(), POLL_MS * (errors > 0 ? 2 ** errors : 1));
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      controller.enqueue(encoder.encode(`retry: 5000\n\n${frame("ready", { latestSeq: cursor, unreadCount: unread })}`));
      pingTimer = setInterval(() => send(frame("ping", { t: Date.now() })), PING_MS);
      pollTimer = setTimeout(() => void poll(), POLL_MS);
    },
    cancel() {
      // Client went away: stop timers; the controller is already closed by the runtime.
      controllerRef = null;
      release();
    },
  });
  request.signal.addEventListener("abort", () => {
    controllerRef = null;
    release();
  }, { once: true });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "private, no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    },
  });
}
