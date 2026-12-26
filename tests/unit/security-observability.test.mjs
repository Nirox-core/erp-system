import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { clientAddressGroup, rateLimitedFailure, rateLimitedResponse, rateLimitKey, toRateLimitResult } from "../../lib/auth/rate-limit-core.ts";
import { alertFingerprint, createMemoryDedupe, errorAlert, isExpectedError, jobFailureAlerts, scrubErrorText } from "../../lib/email/ops-alerts-core.ts";
import { firstValues } from "../../lib/filter-input.ts";
import { answersInTime, healthResponse } from "../../lib/health.ts";
import { eventRoles, isSafeDeepLink, listLink, NOTIFICATION_EVENT_TYPES } from "../../lib/notifications/events.ts";
import { platformSecurityFiltersSchema, securityEventFiltersSchema } from "../../lib/platform/schemas.ts";
import { parseCspReports, scrubReportUrl } from "../../lib/security/csp-report.ts";
import { SECURITY_ALERT_LINKS, SECURITY_EVENT_CATEGORIES } from "../../lib/security/event-types.ts";
import { contentSecurityPolicy, securityHeaders } from "../../lib/security/headers.ts";

test("limit keys: hashes only, one IPv6 network is one client", () => {
  assert.equal(clientAddressGroup("203.0.113.7"), "203.0.113.7");
  assert.equal(clientAddressGroup("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(clientAddressGroup("2001:db8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(clientAddressGroup("2001:0DB8:0001:0002:ffff:1:2:3"), "2001:db8:1:2::/64");
  assert.equal(clientAddressGroup("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientAddressGroup("::1"), "0:0:0:0::/64");
  for (const bad of ["", "unknown", "1.2.3", "<script>"]) assert.equal(clientAddressGroup(bad), "unknown");
  const key = rateLimitKey("sign_in", "account", "person@example.test");
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(key, rateLimitKey("password_reset", "account", "person@example.test"));
  assert.notEqual(key, rateLimitKey("sign_in", "client", "person@example.test"));
});

test("a refused attempt maps to rate_limited and HTTP 429 with Retry-After", async () => {
  const row = { allowed: false, remaining: 0, retry_after_seconds: 61, hit_limit_now: true, limited_by: "account" };
  const limit = toRateLimitResult(row);
  assert.deepEqual(limit, { allowed: false, remaining: 0, retryAfterSeconds: 61, hitLimitNow: true, limitedBy: "account" });
  assert.deepEqual(rateLimitedFailure(limit.retryAfterSeconds), { ok: false, error: "rate_limited", retryAfterSeconds: 61 });
  const res = rateLimitedResponse(0);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "1");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { error: "rate_limited", retryAfterSeconds: 1 });
});

const SECRETS = [
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N",
  "ravi.kumar@buyer.test",
  "postgres://app:hunter2@db.example.test:5432/postgres",
  "sk-live-9f8e7d6c5b",
  "+91 98123 45678",
  "3f2b8c1a-1111-4222-8333-944455566677",
  "Ravi Kumar",
];

test("error emails: no SQL, bound values, secrets or personal data", () => {
  const texts = [
    `Failed query: select * from users where email = $1\nparams: ${SECRETS.join(",")}`,
    `Bearer ${SECRETS[0]} was refused for ${SECRETS[1]}`,
    `connect ${SECRETS[2]} failed`,
    `api_key=${SECRETS[3]} {"password": "${SECRETS[3]}"} access_token: ${SECRETS[3]}`,
    `Key (phone, name)=(${SECRETS[4]}, ${SECRETS[6]}) already exists`,
    `invalid input syntax for type uuid: "${SECRETS[6]}" id ${SECRETS[5]} phone ${SECRETS[4]}`,
    `unexpected value '${SECRETS[6]}'`,
  ];
  for (const text of texts) {
    const alert = errorAlert(new Error(text), "route /orders/[orderId]");
    const email = [alert.subject, ...alert.lines, alert.key].join("\n");
    for (const secret of [...SECRETS, "hunter2"]) assert.ok(!email.includes(secret), `${secret} in ${email}`);
  }
  // What helps to find the problem stays.
  assert.equal(scrubErrorText("Cannot read properties of undefined (reading 'orderNumber')"), "Cannot read properties of undefined (reading 'orderNumber')");
  assert.equal(scrubErrorText('duplicate key value violates unique constraint "orders_tenant_key"'), 'duplicate key value violates unique constraint "orders_tenant_key"');
});

test("the same problem has one fingerprint, a different one has its own", () => {
  const at = (message, where = "route /x") => {
    const err = new Error(message);
    err.stack = `Error: ${message}\n    at load (/srv/app/lib/a.ts:10:5)\n    at run (C:\\work\\app\\lib\\b.ts:20:1)`;
    return errorAlert(err, where);
  };
  const same = alertFingerprint(at("row 17 missing"));
  assert.match(same, /^[0-9a-f]{64}$/);
  assert.equal(same, alertFingerprint(at("row 99 missing")));
  assert.notEqual(same, alertFingerprint(at("other")));
  assert.notEqual(same, alertFingerprint(at("row 17 missing", "route /y")));
  assert.ok(at("x").lines.includes("  load app/lib/a.ts:10"));
  for (const odd of [null, undefined, "text", 7, {}]) assert.ok(errorAlert(odd, "x").subject);
});

test("a closed tab or a missing workspace is no operator alert; a database fault is", () => {
  const named = (name, extra = {}) => Object.assign(new Error("x"), { name, ...extra });
  for (const err of [named("AbortError"), named("NoTenantSessionError")]) assert.ok(isExpectedError(err));
  for (const err of [named("PostgresError", { code: "28000" }), named("TypeError"), null, "text", { name: "AbortError" }]) assert.ok(!isExpectedError(err));
});

test("failed jobs: one email per queue and job type", () => {
  const job = (jobType, errorCode, queue = "marketplace") => ({ queue, jobType, errorCode, jobId: SECRETS[5] });
  const alerts = jobFailureAlerts([job("order_fetch", "timeout"), job("order_fetch", "auth_failed"), job("label_fetch", "bad", "courier"), job("order_fetch", "timeout")]);
  assert.deepEqual(alerts.map((a) => a.key), ["marketplace:order_fetch", "courier:label_fetch"]);
  assert.ok(alerts[0].lines.includes("Failed for good in this run: 3") && alerts[0].lines.includes("Reason: timeout, auth_failed"));
  assert.deepEqual(jobFailureAlerts([]), []);
});

test("without Postgres repeats are held back in memory, and the number of emails is bounded", () => {
  const admit = createMemoryDedupe(1_000, 2);
  assert.deepEqual([admit("a", 0), admit("a", 999), admit("b", 0), admit("c", 0), admit("a", 1_000)], [true, false, true, false, true]);
});

test("security headers: report-only policy, HSTS only in production", () => {
  const byKey = (nodeEnv) => Object.fromEntries(securityHeaders({ nodeEnv, supabaseUrl: "https://abc.supabase.co/x" }).map((h) => [h.key, h.value]));
  const prod = byKey("production");
  assert.equal(prod["Strict-Transport-Security"], "max-age=31536000; includeSubDomains");
  assert.equal(byKey("development")["Strict-Transport-Security"], undefined);
  assert.equal(prod["X-Content-Type-Options"], "nosniff");
  assert.equal(prod["X-Frame-Options"], "DENY");
  assert.equal(prod["Referrer-Policy"], "strict-origin-when-cross-origin");
  assert.equal(prod["Permissions-Policy"], "camera=(), microphone=(), geolocation=()");
  assert.equal(prod["Content-Security-Policy"], undefined, "nothing is blocked yet");
  const csp = prod["Content-Security-Policy-Report-Only"];
  assert.match(csp, /img-src 'self' data: blob: https:\/\/abc\.supabase\.co;/);
  assert.match(csp, /frame-ancestors 'none'; report-uri \/api\/csp-report$/);
  assert.ok(!csp.includes("unsafe-eval") && !/\*|https:(;| )/.test(csp), csp);
  assert.match(contentSecurityPolicy({ nodeEnv: "development", supabaseUrl: undefined }), /'unsafe-eval'/);
  for (const url of [undefined, "", "not a url", "javascript:alert(1)"]) assert.match(contentSecurityPolicy({ nodeEnv: "production", supabaseUrl: url }), /img-src 'self' data: blob:;/);
});

test("CSP reports: both formats, scrubbed, anything else refused", () => {
  const token = "Zk3uW9-longrandomtokenofalink-8812";
  const legacy = JSON.stringify({ "csp-report": { "document-uri": `https://erp.test/quote/acme/${token}?x=1`, "blocked-uri": "https://evil.test/a.js?key=abc", "violated-directive": "script-src 'self'", "script-sample": "secret()" } });
  assert.deepEqual(parseCspReports(legacy), [{ directive: "script-src", blocked: "evil.test/a.js", page: "erp.test/quote/link", source: "-" }]);
  const modern = JSON.stringify([
    { type: "csp-violation", body: { documentURL: `https://erp.test/orders/${SECRETS[5]}`, blockedURL: "inline", effectiveDirective: "style-src-elem\nforged log line" } },
    { type: "deprecation", body: {} },
  ]);
  assert.deepEqual(parseCspReports(modern), [{ directive: "style-src-elem", blocked: "inline", page: "erp.test/orders/[id]", source: "-" }]);
  for (const bad of ["", "no json", "[]", "{}", "null", '"x"', '{"csp-report":1}']) assert.equal(parseCspReports(bad), null, bad);
  assert.equal(parseCspReports(JSON.stringify(Array(50).fill({ type: "csp-violation", body: {} }))).length, 10);
  assert.equal(scrubReportUrl("chrome-extension://abc/x.js"), "chrome-extension:");
  assert.equal(scrubReportUrl("data:text/html,secret"), "data:");
});

test("health: 200 or 503, and nothing about the reason", async () => {
  const now = new Date("2026-01-02T03:04:05.000Z");
  const good = healthResponse(true, now);
  assert.equal(good.status, 200);
  assert.equal(good.headers.get("cache-control"), "no-store");
  assert.deepEqual(await good.json(), { status: "ok", db: "ok", timestamp: now.toISOString() });
  const bad = healthResponse(false, now);
  assert.equal(bad.status, 503);
  assert.deepEqual(await bad.json(), { status: "degraded", db: "error", timestamp: now.toISOString() });
  assert.deepEqual(await answersInTime(Promise.resolve()), { ok: true });
  assert.deepEqual(await answersInTime(new Promise(() => {}), 5), { ok: false, reason: "timeout" });
  assert.deepEqual(await answersInTime(Promise.reject(Object.assign(new Error("connect 10.0.0.1 as app_login"), { code: "ECONNREFUSED" }))), { ok: false, reason: "ECONNREFUSED" });
});

test("security.alert is for owners only and links inside the app", () => {
  assert.ok(NOTIFICATION_EVENT_TYPES.includes("security.alert"));
  assert.deepEqual(eventRoles("security.alert"), ["tenant_admin"]);
  assert.equal(listLink("security.alert"), "/settings/security-events");
  for (const link of [listLink("security.alert"), ...Object.values(SECURITY_ALERT_LINKS)]) {
    assert.ok(isSafeDeepLink(link), link);
    const url = new URL(link, "https://erp.test");
    assert.equal(url.pathname, "/settings/security-events");
    // The page understands the filter; a typo would silently show everything.
    const category = url.searchParams.get("category");
    assert.equal(securityEventFiltersSchema.parse({ category }).category, category ?? undefined);
  }
});

test("every security event, category and summary number has words", () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const copy = JSON.parse(read("messages/en.json")).securityEvents;
  const sql = read("supabase/migrations/20260102000033_security_observability_retention.sql");
  const list = sql.slice(sql.indexOf("CREATE FUNCTION app.security_event_actions(")).match(/ARRAY\[([^\]]+)\]/)[1];
  const actions = [...list.matchAll(/'([a-z_.]+)'/g)].map((m) => m[1].replaceAll(".", "_"));
  assert.equal(actions.length, 26);
  assert.deepEqual(Object.keys(copy.action).sort(), actions.sort());
  assert.deepEqual(Object.keys(copy.category), [...SECURITY_EVENT_CATEGORIES]);
  assert.equal(Object.keys(copy.summary).length, 7);
});

test("every action that alerts in the app also sends its email", () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  const sql = read("supabase/migrations/20260102000033_security_observability_retention.sql");
  const when = /NEW\.action IN \(([^)]+)\)\)\s+EXECUTE FUNCTION app\.tg_audit_security_alert/.exec(sql)[1];
  const app = /ALERT_ACTIONS[^[]+\[([^\]]+)\]/.exec(read("lib/security/alerts.ts"))[1];
  const names = (text) => [...text.matchAll(/['"]([a-z_.]+)['"]/g)].map((m) => m[1]).sort();
  assert.equal(names(app).length, 9);
  assert.deepEqual(names(app), names(when));
});

test("search params: the first value counts, an empty one is absent", () => {
  assert.deepEqual(firstValues({ a: ["1", "2"], b: "", c: "x", d: undefined, e: [] }), { a: "1", b: undefined, c: "x", d: undefined, e: undefined });
});

test("event filters: bad values fall back, and a workspace list has no workspace filter", () => {
  const f = securityEventFiltersSchema.parse({ category: "x", status: "y", from: "2026-13-01", to: "0000-01-01", page: "0", pageSize: "9999", tenantId: SECRETS[5] });
  assert.deepEqual(JSON.parse(JSON.stringify(f)), { page: 1, pageSize: 25 });
  assert.equal(platformSecurityFiltersSchema.parse({ unassigned: "true" }).unassigned, true);
  assert.equal(platformSecurityFiltersSchema.parse({ unassigned: "maybe" }).unassigned, false);
});
