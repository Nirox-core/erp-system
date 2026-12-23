/**
 * Pure helpers for the single-connection SSE client (no DOM, no React): a spec-shaped frame
 * parser for `text/event-stream` bodies read through fetch(), and the HTTP-status policy.
 */
export type SseFrame = { event: string; data: string; id: string | null };

export type SseParser = { push: (chunk: string) => void; flush: () => void };

/** Incremental parser: tolerates CRLF / LF / CR, split chunks, comments (`:`), multi-line data. */
export function createSseParser(onFrame: (frame: SseFrame) => void): SseParser {
  let buffer = "";
  let event = "";
  let id: string | null = null;
  let data: string[] = [];

  const dispatch = () => {
    if (data.length > 0 || event !== "") onFrame({ event: event || "message", data: data.join("\n"), id });
    event = "";
    data = [];
  };

  const line = (raw: string) => {
    if (raw === "") return dispatch();
    if (raw.startsWith(":")) return;
    const i = raw.indexOf(":");
    const field = i === -1 ? raw : raw.slice(0, i);
    let value = i === -1 ? "" : raw.slice(i + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id" && !value.includes("\0")) id = value;
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      let idx: number;
      // A trailing "\r" may be half of "\r\n": wait for the next chunk before splitting on it.
      while ((idx = buffer.search(/\r\n|\n|\r(?!$)/)) !== -1) {
        const len = buffer[idx] === "\r" && buffer[idx + 1] === "\n" ? 2 : 1;
        line(buffer.slice(0, idx));
        buffer = buffer.slice(idx + len);
      }
    },
    flush() {
      if (buffer !== "") line(buffer.replace(/\r$/, ""));
      buffer = "";
      dispatch();
    },
  };
}

export type StreamHttpOutcome = "ok" | "auth" | "rate_limited" | "error";

/** 401/403 halt for good (no retry loop); 429 pauses with a manual Reconnect. */
export function classifyStreamStatus(status: number): StreamHttpOutcome {
  // 204: the support session this tab belonged to is over. Like a sign-out, stop for good.
  if (status === 204 || status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  if (status >= 200 && status < 300) return "ok";
  return "error";
}

export type StreamEnd = "reconnect" | "paused" | "stopped";

/** What to do when a stream frame or the connection ends. */
export function streamEndAction(frame: { event: string; data: string } | null): StreamEnd {
  // The stream pins the access token it opened with: reconnect so fresh cookies are sent. A real
  // sign-out then answers 401/403, which stops for good (classifyStreamStatus).
  if (frame?.event === "session_expired") return "reconnect";
  if (frame?.event === "error") {
    try {
      const reason = (JSON.parse(frame.data) as { reason?: string }).reason;
      return reason === "max_lifetime" ? "reconnect" : "paused";
    } catch {
      return "paused";
    }
  }
  return "reconnect";
}

export function streamUrl(after: number): string {
  const n = Number.isSafeInteger(after) && after > 0 ? after : 0;
  return `/api/notifications/stream?after=${n}`;
}
