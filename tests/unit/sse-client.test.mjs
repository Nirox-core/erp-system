import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyStreamStatus, createSseParser, streamEndAction, streamUrl } from "../../lib/notifications/sse-client.ts";

function parse(chunks) {
  const frames = [];
  const p = createSseParser((f) => frames.push(f));
  for (const c of chunks) p.push(c);
  p.flush();
  return frames;
}

test("parses ready / notification / unread / ping frames with ids", () => {
  const frames = parse([
    'retry: 5000\n\nevent: ready\ndata: {"latestSeq":4,"unreadCount":2}\n\n',
    'id: 5\nevent: notification\ndata: {"id":"a","seq":5}\n\nevent: unread\ndata: {"count":3}\n\nevent: ping\ndata: {"t":1}\n\n',
  ]);
  assert.deepEqual(frames.map((f) => f.event), ["ready", "notification", "unread", "ping"]);
  assert.equal(frames[1].id, "5");
  assert.deepEqual(JSON.parse(frames[0].data), { latestSeq: 4, unreadCount: 2 });
});

test("handles frames split across chunks, CRLF, comments and multi-line data", () => {
  const frames = parse(["event: noti", "fication\r\nda", 'ta: {"a":1}\r', "\n\r\n: keepalive\n\ndata: x\ndata: y\n\n"]);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].event, "notification");
  assert.equal(frames[0].data, '{"a":1}');
  assert.equal(frames[1].event, "message");
  assert.equal(frames[1].data, "x\ny");
});

test("an incomplete trailing frame is not dispatched until a blank line (flush emits what is complete)", () => {
  const frames = [];
  const p = createSseParser((f) => frames.push(f));
  p.push('event: unread\ndata: {"count":1}\n');
  assert.equal(frames.length, 0);
  p.push("\n");
  assert.equal(frames.length, 1);
});

test("HTTP status policy: 401/403 halt, 429 pauses, 5xx errors, 200 ok", () => {
  assert.equal(classifyStreamStatus(204), "auth");
  assert.equal(classifyStreamStatus(401), "auth");
  assert.equal(classifyStreamStatus(403), "auth");
  assert.equal(classifyStreamStatus(429), "rate_limited");
  assert.equal(classifyStreamStatus(503), "error");
  assert.equal(classifyStreamStatus(307), "error");
  assert.equal(classifyStreamStatus(200), "ok");
});

test("end-of-stream policy: session_expired reconnects with fresh cookies, max_lifetime reconnects, other errors pause", () => {
  assert.equal(streamEndAction({ event: "session_expired", data: '{"reason":"session_invalid"}' }), "reconnect");
  assert.equal(streamEndAction({ event: "error", data: '{"reason":"max_lifetime"}' }), "reconnect");
  assert.equal(streamEndAction({ event: "error", data: '{"reason":"unavailable"}' }), "paused");
  assert.equal(streamEndAction({ event: "error", data: "not json" }), "paused");
  assert.equal(streamEndAction(null), "reconnect");
});

test("streamUrl resumes with a sanitized ?after=<latestSeq>", () => {
  assert.equal(streamUrl(42), "/api/notifications/stream?after=42");
  assert.equal(streamUrl(-3), "/api/notifications/stream?after=0");
  assert.equal(streamUrl(Number.NaN), "/api/notifications/stream?after=0");
});
