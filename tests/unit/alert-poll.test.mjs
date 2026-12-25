import assert from "node:assert/strict";
import { test } from "node:test";

import { ALERT_POLL_LIMIT, ALERT_POLL_OVERLAP, AlertTracker, alertPollUrl, classifyPollStatus } from "../../lib/notifications/alert-poll.ts";

const n = (id, seq) => ({ id, seq });
const body = (items, extra = {}) => ({ items, unreadCount: 0, latestSeq: items.at(-1)?.seq ?? 0, more: false, ...extra });
const ids = (list) => list.map((x) => x.id);

test("the page may be larger than the overlap, or the cursor could stand still", () => {
  assert.ok(ALERT_POLL_LIMIT > ALERT_POLL_OVERLAP);
});

test("the first answer only announces what is newer than the rendered list", () => {
  const t = new AlertTracker(50, [n("b", 50)]);
  assert.deepEqual(ids(t.accept(body([n("old", 10), n("b", 50), n("c", 51)]))), ["c"]);
  assert.equal(t.cursor, 51);
  assert.deepEqual(t.accept(body([n("b", 50), n("c", 51)])), []);
});

test("an alert that commits late, below the cursor, is still announced once", () => {
  const t = new AlertTracker(50, []);
  t.accept(body([n("d", 53)]));
  assert.deepEqual(ids(t.accept(body([n("late", 52), n("d", 53)]))), ["late"]);
  assert.deepEqual(t.accept(body([n("late", 52), n("d", 53)])), []);
});

test("a surge summary with the same id and a new seq is announced again", () => {
  const t = new AlertTracker(0, []);
  t.accept(body([n("sum", 5)]));
  assert.deepEqual(ids(t.accept(body([n("sum", 9)]))), ["sum"]);
});

test("a list rendered by the server announces its new unread alerts once, oldest first", () => {
  const t = new AlertTracker(3, [n("a", 3)]);
  assert.deepEqual(t.adopt(3, [n("a", 3)]), []);
  assert.deepEqual(ids(t.adopt(7, [n("x", 7), { ...n("own", 6), read: true }, n("w", 5), n("a", 3)])), ["w", "x"]);
  assert.deepEqual(t.accept(body([n("x", 7)])), []);
  assert.equal(t.cursor, 7);
});

test("a cut answer moves the cursor to its last row, so the next page follows on", () => {
  const t = new AlertTracker(0, []);
  t.accept(body([n("a", 1), n("b", 2)], { latestSeq: 900, more: true }));
  assert.equal(t.cursor, 2);
  t.accept(body([n("c", 3)], { latestSeq: 900 }));
  assert.equal(t.cursor, 900);
});

test("status codes: signed out, stopped, error", () => {
  assert.equal(classifyPollStatus(200), "ok");
  assert.equal(classifyPollStatus(401), "signed_out");
  assert.equal(classifyPollStatus(204), "stopped");
  assert.equal(classifyPollStatus(403), "stopped");
  for (const s of [0, 400, 429, 500, 503]) assert.equal(classifyPollStatus(s), "error");
  assert.equal(alertPollUrl(42), "/api/notifications/poll?after=42");
  assert.equal(alertPollUrl(Number.NaN), "/api/notifications/poll?after=0");
});
