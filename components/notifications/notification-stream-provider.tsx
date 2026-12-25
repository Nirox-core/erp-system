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
import { ALERT_POLL_MS, AlertTracker, alertPollUrl, classifyPollStatus, type AlertPollBody } from "@/lib/notifications/alert-poll";
import { isTabChimeMuted, playNotificationChime } from "@/lib/notifications/chime";
import { REFRESH_EVENT } from "@/lib/session/refresh-event";

/** live: the last check worked. paused: checks are failing and go on. stopped: the session or the role ended. */
export type StreamState = "live" | "paused" | "stopped";

/** A surge is cut into pages; never more than this many requests for one check. */
const MAX_PAGES = 5;
const CHECK_TIMEOUT_MS = 30_000;

type NotificationStreamValue = {
  items: NotificationDTO[];
  unreadCount: number;
  latestSeq: number;
  streamState: StreamState;
  /** A check is running. */
  checking: boolean;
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
  const [streamState, setStreamState] = useState<StreamState>("live");
  const [checking, setChecking] = useState(false);
  const [tracker] = useState(() => new AlertTracker(initialLatestSeq, initialItems));
  const abortRef = useRef<AbortController | null>(null);
  const stoppedRef = useRef(false);
  const lastCheckRef = useRef(0);
  const [listeners] = useState(() => new Set<(n: NotificationDTO) => void>());

  const [readLocally] = useState(() => new Set<string>());
  const markItemReadLocal = useCallback((id: string) => {
    setItems((list) => list.map((n) => (n.id === id ? { ...n, read: true } : n)));
    if (readLocally.has(id)) return; // double click: count it once
    readLocally.add(id);
    setUnreadCount((c) => Math.max(0, c - 1));
  }, [readLocally]);

  const prependItems = useCallback((next: NotificationDTO[]) => {
    if (next.length === 0) return;
    setItems((list) => {
      const seen = new Set(list.map((n) => n.id));
      const merged = [...next.filter((n) => !seen.has(n.id)), ...list];
      return merged.slice(0, 50);
    });
  }, []);

  const onLiveNotification = useCallback((cb: (n: NotificationDTO) => void) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }, [listeners]);

  /** Oldest first. One sound, however many arrived. */
  const announce = useCallback(
    (fresh: readonly NotificationDTO[]) => {
      if (fresh.length === 0) return;
      for (const n of fresh) for (const cb of listeners) cb(n);
      if (chimeEnabled && !isTabChimeMuted()) playNotificationChime();
    },
    [chimeEnabled, listeners]
  );

  // A server refresh (mark read / mark all / feed actions / Refresh) sends a newer snapshot: adopt it, unless a
  // check has already delivered alerts the snapshot does not contain. What it brings is announced all the same.
  useEffect(() => {
    if (initialLatestSeq < tracker.cursor) return;
    const fresh = tracker.adopt(initialLatestSeq, initialItems);
    setLatestSeq(initialLatestSeq);
    setItems(initialItems);
    setUnreadCount(initialUnread);
    announce(fresh);
  }, [announce, initialItems, initialUnread, initialLatestSeq, tracker]);

  const check = useCallback(async () => {
    if (stoppedRef.current || abortRef.current || document.visibilityState !== "visible") return;
    const controller = new AbortController();
    abortRef.current = controller;
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, CHECK_TIMEOUT_MS);
    lastCheckRef.current = Date.now();
    setChecking(true);
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetch(alertPollUrl(tracker.cursor), { cache: "no-store", signal: controller.signal });
        const outcome = classifyPollStatus(res.status);
        if (outcome === "signed_out" || outcome === "stopped") {
          stoppedRef.current = true;
          setStreamState("stopped");
          return;
        }
        if (outcome === "error") throw new Error(`status ${res.status}`);
        const body = (await res.json()) as AlertPollBody;
        if (controller.signal.aborted) return;
        const fresh = tracker.accept(body);
        setLatestSeq(tracker.cursor);
        setUnreadCount(body.unreadCount);
        setStreamState("live");
        if (fresh.length > 0) {
          // A surge summary comes again with the same id: replace it. Newest first.
          const ids = new Set(fresh.map((n) => n.id));
          setItems((list) => [...fresh.toReversed(), ...list.filter((n) => !ids.has(n.id))].slice(0, 50));
          announce(fresh);
        }
        if (!body.more || document.visibilityState !== "visible") return;
      }
    } catch (err) {
      if (controller.signal.aborted && !timedOut) return;
      console.warn("[alerts] check failed", err);
      setStreamState("paused");
    } finally {
      window.clearTimeout(timeout);
      if (abortRef.current === controller) {
        abortRef.current = null;
        setChecking(false);
      }
    }
  }, [announce, tracker]);

  // Once a minute, and only while the tab is visible: a background tab costs nothing. A tab that is shown again
  // catches up straight away if its last check is older than that.
  useEffect(() => {
    stoppedRef.current = false;
    lastCheckRef.current = Date.now(); // the server has just rendered the list
    const checkIfDue = () => {
      if (document.visibilityState === "visible" && Date.now() - lastCheckRef.current >= ALERT_POLL_MS) void check();
    };
    const timer = window.setInterval(checkIfDue, 5_000);
    document.addEventListener("visibilitychange", checkIfDue);
    const checkNow = () => void check();
    window.addEventListener("online", checkNow);
    window.addEventListener(REFRESH_EVENT, checkNow);
    return () => {
      stoppedRef.current = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", checkIfDue);
      window.removeEventListener("online", checkNow);
      window.removeEventListener(REFRESH_EVENT, checkNow);
      abortRef.current?.abort();
      abortRef.current = null;
      setChecking(false);
    };
  }, [check]);

  const value = useMemo(
    () => ({
      items,
      unreadCount,
      latestSeq,
      streamState,
      checking,
      prependItems,
      setUnreadCount,
      markItemReadLocal,
      onLiveNotification,
    }),
    [items, unreadCount, latestSeq, streamState, checking, prependItems, markItemReadLocal, onLiveNotification]
  );

  const [store] = useState(() => createStore(value));
  useEffect(() => {
    store.set(value);
  }, [store, value]);

  return <Ctx.Provider value={store}>{children}</Ctx.Provider>;
}