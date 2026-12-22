"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { NotificationDTO } from "@/lib/notifications/dto";
import { isSafeDeepLink } from "@/lib/notifications/events";
import { isTabChimeMuted, playNotificationChime } from "@/lib/notifications/chime";

export type StreamState = "connecting" | "live" | "paused" | "stopped";

type NotificationStreamValue = {
  items: NotificationDTO[];
  unreadCount: number;
  latestSeq: number;
  streamState: StreamState;
  reconnect: () => void;
  prependItems: (next: NotificationDTO[]) => void;
  setUnreadCount: (n: number) => void;
  markItemReadLocal: (id: string) => void;
  onLiveNotification: (cb: (n: NotificationDTO) => void) => () => void;
};

const Ctx = createContext<NotificationStreamValue | null>(null);

export function useNotificationStream(): NotificationStreamValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useNotificationStream outside provider");
  return v;
}

export function NotificationStreamProvider({
  children,
  initialItems,
  initialUnread,
  initialLatestSeq,
  chimeEnabled,
  toastEnabled,
}: {
  children: ReactNode;
  initialItems: NotificationDTO[];
  initialUnread: number;
  initialLatestSeq: number;
  chimeEnabled: boolean;
  toastEnabled: boolean;
}) {
  const [items, setItems] = useState<NotificationDTO[]>(initialItems);
  const [unreadCount, setUnreadCount] = useState(initialUnread);
  const [latestSeq, setLatestSeq] = useState(initialLatestSeq);
  const [streamState, setStreamState] = useState<StreamState>("connecting");
  const cursorRef = useRef(initialLatestSeq);
  const esRef = useRef<EventSource | null>(null);
  const stoppedRef = useRef(false);
  const listenersRef = useRef(new Set<(n: NotificationDTO) => void>());
  const reconnectNonce = useRef(0);

  const markItemReadLocal = useCallback((id: string) => {
    setItems((list) => list.map((n) => (n.id === id ? { ...n, read: true } : n)));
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
    esRef.current?.close();
    esRef.current = null;
  }, []);

  const probeStream = useCallback(async (after: number): Promise<"ok" | "auth" | "rate_limited" | "error"> => {
    try {
      const res = await fetch(`/api/notifications/stream?after=${after}`, {
        method: "GET",
        headers: { accept: "text/event-stream" },
        credentials: "same-origin",
      });
      if (res.status === 429) return "rate_limited";
      if (res.status === 401 || res.status === 403) return "auth";
      if (!res.ok) return "error";
      void res.body?.cancel();
      return "ok";
    } catch {
      return "error";
    }
  }, []);

  const connect = useCallback(() => {
    closeSource();
    if (stoppedRef.current) return;
    const nonce = ++reconnectNonce.current;
    setStreamState("connecting");
    void (async () => {
      const after = cursorRef.current;
      const probe = await probeStream(after);
      if (nonce !== reconnectNonce.current) return;
      if (probe === "rate_limited") {
        setStreamState("paused");
        return;
      }
      if (probe === "auth") {
        setStreamState("stopped");
        stoppedRef.current = true;
        return;
      }
      if (probe === "error") {
        setStreamState("paused");
        return;
      }

      const url = `/api/notifications/stream?after=${after}`;
      const es = new EventSource(url);
      esRef.current = es;
      setStreamState("live");

      es.addEventListener("ready", (e) => {
        try {
          const data = JSON.parse((e as MessageEvent).data) as { latestSeq?: number; unreadCount?: number };
          if (typeof data.latestSeq === "number") {
            cursorRef.current = Math.max(cursorRef.current, data.latestSeq);
            setLatestSeq(cursorRef.current);
          }
          if (typeof data.unreadCount === "number") setUnreadCount(data.unreadCount);
        } catch {
          /* ignore malformed */
        }
      });

      es.addEventListener("notification", (e) => {
        const ev = e as MessageEvent;
        try {
          const dto = JSON.parse(ev.data) as NotificationDTO;
          if (!dto.id || typeof dto.seq !== "number") return;
          cursorRef.current = Math.max(cursorRef.current, dto.seq);
          setLatestSeq(cursorRef.current);
          setItems((list) => {
            if (list.some((n) => n.id === dto.id)) return list;
            return [dto, ...list].slice(0, 50);
          });
          setUnreadCount((c) => c + (dto.read ? 0 : 1));
          for (const cb of listenersRef.current) cb(dto);
          if (chimeEnabled && !isTabChimeMuted()) playNotificationChime();
          if (toastEnabled && !dto.read && isSafeDeepLink(dto.deepLink)) {
            /* toast host listens via onLiveNotification */
          }
        } catch {
          /* ignore */
        }
      });

      es.addEventListener("unread", (e) => {
        try {
          const data = JSON.parse((e as MessageEvent).data) as { count?: number };
          if (typeof data.count === "number") setUnreadCount(data.count);
        } catch {
          /* ignore */
        }
      });

      es.addEventListener("session_expired", () => {
        stoppedRef.current = true;
        closeSource();
        setStreamState("stopped");
      });

      es.addEventListener("error", () => {
        closeSource();
        if (stoppedRef.current) return;
        setStreamState("paused");
        /* Server max stream lifetime (~15m): user can Reconnect with ?after=latestSeq */
      });
    })();
  }, [chimeEnabled, closeSource, probeStream, toastEnabled]);

  const reconnect = useCallback(() => {
    stoppedRef.current = false;
    connect();
  }, [connect]);

  useEffect(() => {
    stoppedRef.current = false;
    connect();
    return () => {
      stoppedRef.current = true;
      closeSource();
    };
  }, [connect, closeSource]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "visible" && streamState === "paused" && !stoppedRef.current) reconnect();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [reconnect, streamState]);

  const value = useMemo(
    () => ({
      items,
      unreadCount,
      latestSeq,
      streamState,
      reconnect,
      prependItems,
      setUnreadCount,
      markItemReadLocal,
      onLiveNotification,
    }),
    [items, unreadCount, latestSeq, streamState, reconnect, prependItems, markItemReadLocal, onLiveNotification]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}