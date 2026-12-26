/**
 * Integration: shared sign-in limit, security alerts (in-app and email), security events for owners and platform admins,
 * operator emails, /api/health and /api/csp-report, against the local stack. Every test makes its own people and client address.
 */
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, connectAuthenticator, createAuthUser, expectRedirect, RedirectSignal, requestState, signInJar } from "./helpers.mts";

let clientIp = "";
const newClient = (address = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`) => (clientIp = address);
mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": clientIp }) },
});
mock.module("next/cache", { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (url: string) => {
      throw new RedirectSignal(url);
    },
    notFound: () => {
      throw new Error("notFound");
    },
    forbidden: () => {
      throw new Error("forbidden");
    },
  },
});
// Next runs these after the response: here they wait until settle(), when the action and its transaction are over.
const realServer = await import("next/server");
let later: (() => Promise<unknown>)[] = [];
mock.module("next/server", { namedExports: { NextResponse: realServer.NextResponse, after: (fn: () => Promise<unknown>) => void later.push(fn) } });
const settle = async () => {
  const work = later;
  later = [];
  for (const fn of work) await fn();
};

process.env.EMAIL_LIVE_ENABLED = "false";
process.env.ALERT_OPS_EMAIL = "ops@erp.test";
process.env.NEXT_PUBLIC_APP_URL = "http://127.0.0.1:3000";

const { getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools, withTenant } = await import("@/lib/db");
const { logAction } = await import("@/lib/audit/log-action");
const { recentEmailDeliveries } = await import("@/lib/email/resend");
const { recipientRef } = await import("@/lib/email/resend-core");
const { reportJobFailures, reportServerError } = await import("@/lib/email/ops-alerts");
const { listSecurityEvents } = await import("@/lib/security/events");
const { listPlatformSecurityEvents } = await import("@/lib/platform/queries");
const auth = await import("@/app/(auth)/actions");
const pw = await import("@/app/(auth)/password-actions");
const team = await import("@/app/(dashboard)/settings/team/actions");
const notifySettings = await import("@/app/(dashboard)/settings/notifications/actions");
const health = await import("@/app/api/health/route");
const csp = await import("@/app/api/csp-report/route");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as { seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]> };

const db = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
type Person = { email: string; password: string; tenantId: string; membershipId: string };

async function person(role: string, tenantId: string = randomUUID()): Promise<Person> {
  const id = randomUUID().slice(0, 8);
  const email = `s1d-${id}@example.test`;
  const password = `Start-pass-${id}`;
  await createAuthUser(email, password);
  await db`insert into public.tenants (id, slug, name, country_code) values (${tenantId}, ${`s1d-${id}`}, 'S1D Co', 'IN') on conflict (id) do nothing`;
  const [m] = await db<{ id: string }[]>`insert into public.tenant_memberships (tenant_id, user_id, role)
    select ${tenantId}, id, ${role}::public.tenant_membership_role from public.users where email = ${email} returning id`;
  return { email, password, tenantId, membershipId: m!.id };
}
/** Owners need the second step before they can open their workspace. */
async function login(p: Person, owner = false): Promise<void> {
  const jar = await signInJar(p.email, p.password);
  if (owner) await connectAuthenticator(jar, p.email);
  requestState.jar = jar;
}
const attempt = (email: string, password: string) => {
  const form = new FormData();
  form.set("email", email);
  form.set("password", password);
  requestState.jar = new CookieJar();
  return auth.signInAction({}, form);
};
const sentTo = (kind: string, email: string) => recentEmailDeliveries().filter((d) => d.kind === kind && d.toRef === recipientRef(email)).length;
const alerts = (tenantId: string) =>
  db<{ body: string | null; deep_link: string; audience_roles: string[]; all: string }[]>`
    select body, deep_link, audience_roles, row_to_json(n)::text as all from public.notifications n
    where tenant_id = ${tenantId} and event_type = 'security.alert' and payload ? 'audit_id' order by created_at`;

describe("security and observability", { timeout: 300_000 }, () => {
  let platformAdmin: { email: string; password: string };
  before(async () => {
    platformAdmin = (await devUsers.seedDevUsers()).find((u) => u.key === "admin")!;
    await db`delete from app.ops_alert_dedupe`;
  });
  beforeEach(() => {
    newClient();
    later = [];
  });
  after(async () => {
    await getClient().end();
    await closeAnonymousPools();
    await db.end();
  });

  it("ten wrong passwords lock the account for every client, log it and alert the owner once", async () => {
    const owner = await person("tenant_admin");
    const victim = await person("viewer", owner.tenantId);
    // Parallel, from different clients: the count is in Postgres and no attempt slips through.
    const results = await Promise.all(Array.from({ length: 12 }, () => (newClient(), attempt(victim.email, "wrong"))));
    assert.deepEqual(results.map((r) => r.error).sort(), [...Array(10).fill("invalid_credentials"), "rate_limited", "rate_limited"]);
    newClient();
    const right = await attempt(` ${victim.email.toUpperCase()}`, victim.password);
    assert.equal(right.error, "rate_limited", "the right password does not help now");
    assert.ok(right.retryAfterSeconds! > 0 && right.retryAfterSeconds! <= 900);
    await settle();

    const rows = await db<{ action: string; tenant_id: string; all: string }[]>`
      select action, tenant_id, row_to_json(a)::text as all from public.audit_logs a where tenant_id = ${owner.tenantId} and action like 'auth.%'`;
    assert.ok(rows.some((r) => r.action === "auth.sign_in_rate_limited") && rows.some((r) => r.action === "auth.login_failed"));
    for (const r of rows) assert.ok(!r.all.includes(victim.email) && !r.all.includes("wrong"), r.all);
    const seen = await alerts(owner.tenantId);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]!.audience_roles, ["tenant_admin"]);
    assert.ok(!seen[0]!.all.includes(victim.email) && seen[0]!.body!.includes("s***@example.test"), seen[0]!.all);
    assert.equal(sentTo("security.alert.sign_in", owner.email), 1);
    assert.equal(sentTo("security.alert.sign_in", victim.email), 1);
    const stored = await db<{ n: string }[]>`select count(*)::text n from app.auth_rate_limits l where row_to_json(l)::text like '%@%' or row_to_json(l)::text like ${`%${clientIp}%`}`;
    assert.equal(stored[0]!.n, "0", "only hashes are stored");
  });

  it("one client trying many addresses is stopped, and that is no alert for the workspace typed last", async () => {
    const owner = await person("tenant_admin");
    for (let i = 0; i < 30; i += 10) {
      const batch = await Promise.all(Array.from({ length: 10 }, () => attempt(`nobody-${randomUUID()}@example.test`, "wrong")));
      assert.ok(batch.every((r) => r.error === "invalid_credentials"), JSON.stringify(batch));
    }
    assert.equal((await attempt(owner.email, owner.password)).error, "rate_limited");
    await settle();
    assert.equal((await alerts(owner.tenantId)).length, 0);
    assert.equal(sentTo("security.alert.sign_in", owner.email), 0);
    const [row] = await db<{ tenant_id: string | null }[]>`select tenant_id from public.audit_logs where action = 'auth.sign_in_rate_limited' and metadata->>'ip' = ${clientIp}`;
    assert.ok(row && row.tenant_id === null);
  });

  it("a correct sign-in starts the count again", async () => {
    const p = await person("viewer");
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 9; i++) assert.equal((await attempt(p.email, "wrong")).error, "invalid_credentials");
      assert.equal(await expectRedirect(attempt(p.email, p.password)), "/dashboard");
    }
  });

  it("reset links: the fourth request is refused, for known and unknown addresses alike", async () => {
    const known = await person("viewer");
    for (const email of [known.email, `nobody-${randomUUID()}@example.test`]) {
      newClient();
      for (let i = 0; i < 3; i++) assert.deepEqual(await pw.requestPasswordResetAction(email), { ok: true });
      const fourth = await pw.requestPasswordResetAction(email);
      assert.ok(!fourth.ok && fourth.error === "rate_limited" && fourth.retryAfterSeconds! > 0, JSON.stringify(fourth));
    }
  });

  it("one client asking for links to ever new addresses leaves few rows behind", async () => {
    for (let i = 0; i < 30; i++) {
      const res = await pw.requestPasswordResetAction(`nobody-${randomUUID()}@example.test`);
      assert.equal(res.ok, i < 10, `request ${i + 1}`);
    }
    await settle();
    const rows = await db<{ status: string }[]>`select status from public.audit_logs where action = 'auth.password_reset_requested' and metadata->>'ip' = ${clientIp}`;
    assert.deepEqual(rows.map((r) => r.status).sort(), ["denied", ...Array(10).fill("success")]);
  });

  it("one IPv6 network is one client, for the limits and for the rows they leave", async () => {
    const network = `2001:db8:${randomUUID().slice(0, 4)}:${randomUUID().slice(0, 4)}`;
    for (let i = 0; i < 30; i++) {
      newClient(`${network}::${(i + 1).toString(16)}`);
      const res = await pw.requestPasswordResetAction(`nobody-${randomUUID()}@example.test`);
      assert.equal(res.ok, i < 10, `request ${i + 1}`);
    }
    await settle();
    const rows = await db<{ status: string }[]>`select status from public.audit_logs where action = 'auth.password_reset_requested' and metadata->>'ip' like ${`${network}::%`}`;
    assert.deepEqual(rows.map((r) => r.status).sort(), ["denied", ...Array(10).fill("success")]);
  });

  it("the confirmation email can be asked for three times, then the person has to wait", async () => {
    const address = `nobody-${randomUUID()}@example.test`;
    for (let i = 0; i < 3; i++) assert.notEqual(await auth.resendConfirmationAction(address), "failed");
    const before = (await db<{ n: number }[]>`select cardinality(hits) as n from app.auth_rate_limits where scope = 'resend_confirmation' order by updated_at desc limit 1`)[0]!.n;
    assert.equal(before, 3);
    assert.equal(await auth.resendConfirmationAction(address), "rate_limited");
  });

  it("a removed member is still named in the event about the removal", async () => {
    const owner = await person("tenant_admin");
    const member = await person("viewer", owner.tenantId);
    await login(owner, true);
    const res = await team.removeMemberAction({ membershipId: member.membershipId });
    assert.equal(res.ok, true, JSON.stringify(res));
    const [row] = (await listSecurityEvents({ category: "team" })).rows;
    assert.deepEqual([row!.action, row!.actorEmail, row!.accountEmail], ["member.removed", owner.email, member.email]);
  });

  it("a role change alerts the owners after the commit; a change that is rolled back alerts nobody", async () => {
    const owner = await person("tenant_admin");
    const member = await person("viewer", owner.tenantId);
    await login(owner, true);
    await assert.rejects(
      withTenant(async (tx) => {
        await logAction(tx, { action: "member.removed", entityType: "membership", entityId: member.membershipId });
        throw new Error("undo");
      }),
      /undo/
    );
    await settle();
    assert.equal(sentTo("security.alert.access_change", owner.email), 0);
    assert.equal((await alerts(owner.tenantId)).length, 0);

    const res = await team.changeMemberRoleAction({ membershipId: member.membershipId, role: "sales_rep" });
    assert.equal(res.ok, true, JSON.stringify(res));
    await settle();
    const seen = await alerts(owner.tenantId);
    assert.deepEqual(seen.map((a) => [a.body, a.deep_link]), [["From viewer to sales_rep", "/settings/security-events?category=team"]]);
    assert.equal(sentTo("security.alert.access_change", owner.email), 1);
    assert.equal(sentTo("security.alert.access_change", member.email), 0);
  });

  it("security events: owners see their workspace, other roles and workspaces see nothing", async () => {
    const owner = await person("tenant_admin");
    const manager = await person("operations_manager", owner.tenantId);
    const stranger = await person("tenant_admin");
    await attempt(manager.email, "wrong");
    await attempt(manager.email, "wrong");
    await login(owner, true);
    const res = await team.changeMemberRoleAction({ membershipId: manager.membershipId, role: "viewer" });
    assert.equal(res.ok, true);
    await team.changeMemberRoleAction({ membershipId: manager.membershipId, role: "operations_manager" });

    const all = await listSecurityEvents();
    assert.deepEqual(all.rows.map((r) => r.action).sort(), ["auth.login_failed", "member.role_changed", "member.role_changed"]);
    const failed = all.rows.find((r) => r.action === "auth.login_failed")!;
    assert.equal(failed.accountEmail, manager.email, "owners may know whose account it was");
    assert.equal(failed.actorEmail, null);
    assert.equal(failed.ip, clientIp);
    assert.ok(!JSON.stringify(all).includes("sha256") && !JSON.stringify(all).includes("client_ref"));
    const changes = await listSecurityEvents({ category: "team", pageSize: 1 });
    assert.equal(changes.totalRows, 2);
    assert.equal(changes.rows.length, 1);
    assert.deepEqual(changes.rows[0]!.details, { oldRole: "viewer", newRole: "operations_manager" });
    assert.equal(changes.rows[0]!.actorEmail, owner.email);
    assert.equal(changes.rows[0]!.accountEmail, manager.email, "whose role it was");
    assert.equal(changes.summary.roleChanges7d, 2);
    assert.equal(changes.summary.failedSignIns24h, 1, "the repeat inside a minute is counted with the next row");
    assert.equal((await listSecurityEvents({ status: "failed" })).rows.every((r) => r.status === "failed"), true);
    assert.equal((await listSecurityEvents({ to: "2020-01-01" })).totalRows, 0);

    await login(manager);
    await assert.rejects(listSecurityEvents(), /forbidden/);
    await assert.rejects(listPlatformSecurityEvents(), /forbidden/);
    requestState.jar = await signInJar(owner.email, owner.password, { secondStep: false });
    assert.match(await expectRedirect(listSecurityEvents()), /^\/mfa-challenge/, "the first step is not enough");
    requestState.jar = new CookieJar();
    assert.match(await expectRedirect(listSecurityEvents()), /^\/sign-in/);
    await login(stranger, true);
    const theirs = await listSecurityEvents({ category: "team", tenantId: owner.tenantId } as Parameters<typeof listSecurityEvents>[0]);
    assert.equal(theirs.totalRows, 0);
    await assert.rejects(listPlatformSecurityEvents(), /forbidden/);
  });

  it("platform events: super admins see every workspace and sign-ins that belong to none", async () => {
    const owner = await person("tenant_admin");
    await attempt(owner.email, "wrong");
    await attempt(`nobody-${randomUUID()}@example.test`, "wrong");
    requestState.jar = await signInJar(platformAdmin.email, platformAdmin.password);
    const mine = await listPlatformSecurityEvents({ tenantId: owner.tenantId });
    assert.deepEqual(mine.rows.map((r) => [r.action, r.tenantId, r.tenantName, r.accountEmail]), [["auth.login_failed", owner.tenantId, "S1D Co", owner.email]]);
    assert.equal(mine.summary.failedSignIns24h, 1);
    const none = await listPlatformSecurityEvents({ unassigned: true, category: "sign_in" });
    assert.ok(none.rows.length > 0 && none.rows.every((r) => r.tenantId === null && r.accountEmail === null));
    assert.ok(none.rows.some((r) => r.ip === clientIp));
  });

  it("only an owner can change who hears about security alerts", async () => {
    const owner = await person("tenant_admin");
    const manager = await person("operations_manager", owner.tenantId);
    const rule = { eventType: "security.alert" as const, enabled: false, inApp: false, channels: [], audienceRoles: [], bypassQuietHours: false };
    const save = () => notifySettings.saveAlertRuleAction(rule);
    await login(manager);
    const refused = await save();
    assert.ok(!refused.ok && refused.error === "forbidden", JSON.stringify(refused));
    assert.equal((await db`select 1 from public.notification_rules where tenant_id = ${owner.tenantId}`).length, 0);
    await login(owner, true);
    assert.equal((await save()).ok, true);
  });

  it("operator emails: one per problem in 30 minutes, also for failed jobs", async () => {
    const count = (kind: string) => sentTo(kind, "ops@erp.test");
    const err = new Error(`boom ${randomUUID()}`);
    await Promise.all([1, 2, 3].map(() => reportServerError(err, "route /x")));
    assert.equal(count("ops.app_error"), 1);
    await reportServerError(new TypeError("other"), "route /x");
    assert.equal(count("ops.app_error"), 2);
    const failure = { queue: "courier" as const, jobType: "label_fetch", errorCode: "timeout", jobId: randomUUID() };
    await reportJobFailures([failure, failure]);
    await reportJobFailures([failure]);
    assert.equal(count("ops.job_failed"), 1);
    await db`update app.ops_alert_dedupe set sent_at = now() - interval '31 minutes' where kind = 'job_failed'`;
    await reportJobFailures([failure]);
    assert.equal(count("ops.job_failed"), 2);
    process.env.ALERT_OPS_EMAIL = "";
    await reportServerError(new Error("nobody to tell"), "route /y");
    process.env.ALERT_OPS_EMAIL = "ops@erp.test";
    assert.equal(count("ops.app_error"), 2);
  });

  it("/api/health and /api/csp-report", async () => {
    const answers = await Promise.all(Array.from({ length: 25 }, () => health.GET()));
    for (const res of answers) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.deepEqual(Object.keys(await res.json()).sort(), ["db", "status", "timestamp"]);
    }
    const post = (body: string) => csp.POST(new Request("http://localhost/api/csp-report", { method: "POST", body }));
    const report = JSON.stringify({ "csp-report": { "document-uri": "https://erp.test/orders", "blocked-uri": "inline", "violated-directive": "script-src" } });
    assert.equal((await post(report)).status, 204);
    assert.equal((await post("nonsense")).status, 400);
    assert.equal((await post("x".repeat(20_000))).status, 413);
    for (let i = 0; i < 17; i++) assert.equal((await post(report)).status, 204);
    const limited = await post(report);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
  });
});
