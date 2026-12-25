import assert from "node:assert/strict";
import { test } from "node:test";

import { safeNext, signInUrl } from "../../lib/auth/sign-in-url.ts";
import { ACTIVITY_REPORT_MS, countdown, idlePhase, parseStamp, shouldReport } from "../../lib/session/idle.ts";
import { AUTH_COOKIE_MAX_AGE_SECONDS, authCookieOptions } from "../../lib/supabase/cookies.ts";

const H = 3_600_000;
const MIN = 60_000;

test("active, then a warning for the last five minutes, then expired", () => {
  assert.equal(idlePhase(0, 0, 2 * H).phase, "active");
  assert.equal(idlePhase(2 * H - 5 * MIN - 1, 0, 2 * H).phase, "active");
  assert.deepEqual(idlePhase(2 * H - 5 * MIN, 0, 2 * H), { phase: "warning", remainingMs: 5 * MIN });
  assert.equal(idlePhase(2 * H - 1, 0, 2 * H).phase, "warning");
  assert.equal(idlePhase(2 * H, 0, 2 * H).phase, "expired");
  assert.equal(idlePhase(50 * H, 0, 2 * H).phase, "expired", "a laptop that slept");
  assert.equal(idlePhase(0, 10 * H, 2 * H).remainingMs, 2 * H, "a clock set back does not stretch the limit");
});

test("activity is reported at most every two minutes", () => {
  assert.equal(shouldReport(1000, null), true);
  assert.equal(shouldReport(ACTIVITY_REPORT_MS + 999, 1000), false);
  assert.equal(shouldReport(ACTIVITY_REPORT_MS + 1000, 1000), true);
  assert.equal(shouldReport(1000, 2000), true, "clock set back");
});

test("countdown and stored values", () => {
  assert.equal(countdown(245_000), "4:05");
  assert.equal(countdown(1), "0:01");
  assert.equal(countdown(-5), "0:00");
  assert.equal(parseStamp("123"), 123);
  for (const bad of [null, "", "x", "-1", "1.5", "1e999"]) assert.equal(parseStamp(bad), null);
});

test("the way back stays on this site and never loops to sign-in", () => {
  assert.equal(signInUrl("/orders?tab=open&q=a b", "idle"), "/sign-in?next=%2Forders%3Ftab%3Dopen%26q%3Da%2520b&reason=idle");
  assert.equal(signInUrl("/procurement"), "/sign-in?next=%2Fprocurement");
  for (const none of [null, "/", "//evil.test", "/\\evil.test", "https://evil.test", "/\t/evil.test", "/sign-in?next=/x", "/sign-up", `/${"a".repeat(600)}`]) {
    assert.equal(signInUrl(none), "/sign-in", String(none));
  }
  assert.equal(safeNext(`/${"a".repeat(600)}`), null, "longer than the sign-in form accepts");
  assert.equal(safeNext(`/${"ü".repeat(200)}`), null, "longer once encoded");
  assert.equal(safeNext("/a/..//evil.test"), null, "normalised into a protocol-relative address");
});

test("open redirects: every known bypass is refused, ordinary pages pass", () => {
  for (const bad of [
    "//evil.com", "/\\evil.com", "\\\\evil.com", "https://evil.com", "http://evil.com", "//evil.com/%2f..", "/%09/evil.com", "/\t/evil.com", "/\n/evil.com",
    "/%5Cevil.com", "/%5cevil.com", "/%2Fevil.com", "/%2f%2fevil.com", "/orders%0d%0aLocation:%20https://evil.com", "/orders\r\nSet-Cookie: a=b", "/%00/evil.com",
    "javascript:alert(1)", "data:text/html,x", "https:evil.com", "https:/evil.com", "@evil.com", ".evil.com", " //evil.com", "/..//evil.com", "/%2e%2e//evil.com", "",
  ]) {
    assert.equal(safeNext(bad), null, JSON.stringify(bad));
    assert.ok(!signInUrl(bad).includes("evil"), JSON.stringify(bad));
  }
  for (const good of ["/orders", "/orders?tab=all&q=a%0Ab", "/orders?next=//evil.com", "/@evil.com", "/crm/deals#x", "/catalog/50%25"]) assert.equal(safeNext(good), good);
});

test("sign-in cookies: hidden from scripts, short-lived, removals stay removals", () => {
  const o = authCookieOptions({ path: "/", sameSite: "lax", httpOnly: false, maxAge: 400 * 86_400 });
  assert.equal(o.httpOnly, true);
  assert.equal(o.sameSite, "lax");
  assert.equal(o.maxAge, AUTH_COOKIE_MAX_AGE_SECONDS);
  assert.equal(authCookieOptions({ maxAge: 0 }).maxAge, 0);
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  assert.equal(authCookieOptions({}).secure, true);
  if (env === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env;
});
