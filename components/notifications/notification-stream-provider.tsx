"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import type { NotificationDTO } from "@/lib/notifications/dto";
import { classifyStreamStatus, createSseParser, streamEndAction, streamUrl, type SseFrame, type StreamEnd } from "@/lib/notifications/sse-client";
import { isTabChimeMuted, playNotificationChime } from "@/lib/notifications/chime";

export type StreamState = "connecting" | "live" | "paused" | "stopped";

type NotificationStreamValue = {
  items: NotificationDTO[];
  unreadCount: number;
  latestSeq: number;
  streamState: StreamState;
  pauseReason: "rate_limited" | "error" | null;
  reconnect: () => void;
  prependItems: (next: NotificationDTO[]) => void;
  setUnreadCount: (n: number) => void;
  markItemReadLocal: (id: string) => void;
  onLiveNotification: (cb: (n: NotificationDTO) => void) => () => void;
};

/**
 * The context holds a store that never changes identity; consumers subscribe to it. A context
 * *value* that changes above a still-streaming Suspense boundary makes React drop that section's
 * server HTML and re-render it on the client (a visible duplicate), and this provider wraps every
 * page.
 */
function createStore(initial: NotificationStreamValue) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: () => value,
    getServer: () => initial,
    set: (next: NotificationStreamValue) => {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

const Ctx = createContext<ReturnType<typeof createStore> | null>(null);

export function useNotificationStream(): NotificationStreamValue {
  const store = useContext(Ctx);
  if (!store) throw new Error("useNotificationStream outside provider");
  return useSyncExternalStore(store.subscribe, store.get, store.getServer);
}

export function NotificationStreamProvider({
  children,
  initialItems,
  initialUnread,
  initialLatestSeq,
  chimeEnabled,
}: {
  children: ReactNode;
  initialItems: NotificationDTO[];
  initialUnread: number;
  initialLatestSeq: number;
  chimeEnabled: boolean;
}) {
  const [items, setItems] = useState<NotificationDTO[]>(initialItems);
  const [unreadCount, setUnreadCount] = useState(initialUnread);
  const [latestSeq, setLatestSeq] = useState(initialLatestSeq);
  const [streamState, setStreamState] = useState<StreamState>("connecting");
  const cursorRef = useRef(initialLatestSeq);
  const knownIdsRef = useRef(new Set(initialItems.map((n) => n.id)));
  const abortRef = useRef<AbortController | null>(null);
  const shortEndsRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pauseReason, setPauseReason] = useState<"rate_limited" | "error" | null>(null);
  const stoppedRef = useRef(false);
  const listenersRef = useRef(new Set<(n: NotificationDTO) => void>());
  const reconnectNonce = useRef(0);

  // A server refresh (mark read / mark all / feed actions) sends a newer snapshot: adopt it, unless
  // the stream has already delivered alerts the snapshot does not contain.
  useEffect(() => {
    if (initialLatestSeq < cursorRef.current) return;
    cursorRef.current = initialLatestSeq;
    setLatestSeq(initialLatestSeq);
    for (const n of initialItems) knownIdsRef.current.add(n.id);
    setItems(initialItems);
    setUnreadCount(initialUnread);
  }, [initialItems, initialUnread, initialLatestSeq]);

  const readLocallyRef = useRef(new Set<string>());
  const markItemReadLocal = useCallback((id: string) => {
    setItems((list) => list.map((n) => (n.id === id ? { ...n, read: true } : n)));
    if (readLocallyRef.current.has(id)) return; // double click: count it once
    readLocallyRef.current.add(id);
    setUnreadCount((c) => Math.max(0, c - 1));
  }, []);

  const prependItems = useCallback((next: NotificationDTO[]) => {
    if (next.length === 0) return;
    setItems((list) => {
      const seen = new Set(list.map((n) => n.id));
      const merged = [...next.filter((n) => !seen.has(n.id)), ...list];
      return merged.slice(0, 50);
    });
  }, []);

  const onLiveNotification = useCallback((cb: (n: NotificationDTO) => void) => {
    listenersRef.current.add(cb);
    return () => listenersRef.current.delete(cb);
  }, []);

  const closeSource = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const handleFrame = useCallback(
    (frame: SseFrame) => {
      let data: unknown;
      try {
        data = JSON.parse(frame.data);
      } catch {
        return; // ignore malformed frames
      }
      if (frame.event === "ready") {
        const d = data as { latestSeq?: number; unreadCount?: number };
        if (typeof d.latestSeq === "number") {
          cursorRef.current = Math.max(cursorRef.current, d.latestSeq);
          setLatestSeq(cursorRef.current);
        }
        if (typeof d.unreadCount === "number") setUnreadCount(d.unreadCount);
      } else if (frame.event === "notification") {
        const dto = data as NotificationDTO;
        if (!dto.id || typeof dto.seq !== "number") return;
        cursorRef.current = Math.max(cursorRef.current, dto.seq);
        setLatestSeq(cursorRef.current);
        // A surge summary is re-sent with the same id and a new seq/title: replace it, count it once.
        const known = knownIdsRef.current.has(dto.id);
        knownIdsRef.current.add(dto.id);
        setItems((list) => [dto, ...list.filter((n) => n.id !== dto.id)].slice(0, 50));
        if (!known && !dto.read) setUnreadCount((c) => c + 1);
        for (const cb of listenersRef.current) cb(dto);
        if (chimeEnabled && !isTabChimeMuted()) playNotificationChime();
      } else if (frame.event === "unread") {
        const d = data as { count?: number };
        if (typeof d.count === "number") setUnreadCount(d.count);
      }
      // "ping" only keeps proxies open.
    },
    [chimeEnabled]
  );

  /** One streaming fetch per tab: the same request is the probe and the stream. */
  const connect = useCallback(() => {
    closeSource();
    if (stoppedRef.current) return;
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    const controller = new AbortController();
    abortRef.current = controller;
    const nonce = ++reconnectNonce.current;
    const current = () => nonce === reconnectNonce.current && !controller.signal.aborted;
    setStreamState("connecting");

    void (async () => {
      const state: { end: StreamEnd } = { end: "paused" };
      try {
        const res = await fetch(streamUrl(cursorRef.current), {
          method: "GET",
          headers: { accept: "text/event-stream" },
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        if (!current()) return;
        const outcome = classifyStreamStatus(res.status);
        if (outcome === "auth") {
          stoppedRef.current = true;
          setStreamState("stopped");
          return;
        }
        if (outcome !== "ok" || !res.body || !res.headers.get("content-type")?.includes("text/event-stream")) {
          setStreamState("paused"); // 429 (too many tabs) or transient failure: manual Reconnect
          setPauseReason(outcome === "rate_limited" ? "rate_limited" : "error");
          return;
        }
        const openedAt = Date.now();
        setStreamState("live");
        setPauseReason(null);
        state.end = "reconnect";
        const parser = createSseParser((frame) => {
          if (frame.event === "session_expired" || frame.event === "error") state.end = streamEndAction(frame);
          else handleFrame(frame);
        });
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.push(value);
          if (!current()) return;
        }
        parser.flush();
        // A connection that keeps closing right away (broken proxy) must not loop forever.
        shortEndsRef.current = Date.now() - openedAt < 10_000 ? shortEndsRef.current + 1 : 0;
        if (shortEndsRef.current >= 3 && state.end === "reconnect") state.end = "paused";
      } catch {
        if (!current()) return; // aborted by cleanup / newer connect
        state.end = "paused";
      }
      if (!current()) return;
      const finalEnd: StreamEnd = (state as { end: StreamEnd }).end;
      if (finalEnd === "stopped") {
        stoppedRef.current = true;
        setStreamState("stopped");
      } else if (finalEnd === "paused") {
        setStreamState("paused");
        setPauseReason("error");
      } else {
        // Clean end (15-minute max lifetime): resume after the last seen seq.
        setStreamState("connecting");
        retryTimerRef.current = setTimeout(() => {
          if (nonce === reconnectNonce.current && !stoppedRef.current) connect();
        }, 1_000);
      }
    })();
  }, [closeSource, handleFrame]);

  const reconnect = useCallback(() => {
    stoppedRef.current = false;
    shortEndsRef.current = 0;
    connect();
  }, [connect]);

  useEffect(() => {
    stoppedRef.current = false;
    connect();
    return () => {
      stoppedRef.current = true;
      reconnectNonce.current += 1;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      closeSource();
    };
  }, [connect, closeSource]);

  // Retry a paused stream when the tab is shown again or the network returns.
  useEffect(() => {
    const retry = () => {
      if (document.visibilityState === "visible" && streamState === "paused" && !stoppedRef.current) reconnect();
    };
    document.addEventListener("visibilitychange", retry);
    window.addEventListener("online", retry);
    return () => {
      document.removeEventListener("visibilitychange", retry);
      window.removeEventListener("online", retry);
    };
  }, [reconnect, streamState]);

  const value = useMemo(
    () => ({
      items,
      unreadCount,
      latestSeq,
      streamState,
      pauseReason,
      reconnect,
      prependItems,
      setUnreadCount,
      markItemReadLocal,
      onLiveNotification,
    }),
    [items, unreadCount, latestSeq, streamState, pauseReason, reconnect, prependItems, markItemReadLocal, onLiveNotification]
  );

  const [store] = useState(() => createStore(value));
  useEffect(() => {
    store.set(value);
  }, [store, value]);

  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}