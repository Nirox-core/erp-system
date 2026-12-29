/**
 * Integration: password reset and change, two-step login and recovery codes, against the local stack: real Supabase Auth,
 * real emails (local mailbox), real authenticator codes (RFC 6238). Every test makes its own people.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, createAuthUser, expectRedirect, jarClient, RedirectSignal, requestState, signInJar, totp, totpSecrets } from "./helpers.mts";

const requestHeaders = {
  host: "127.0.0.1:3000",
  "x-forwarded-for": "203.0.113.77",
  "x-oms-path": "/orders?tab=open",
};
mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers(requestHeaders) },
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
const realServer = await import("next/server");
let background: Promise<unknown>[] = [];
mock.module("next/server", {
  namedExports: { NextResponse: realServer.NextResponse, after: (fn: () => Promise<unknown>) => void background.push(fn()) },
});

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
process.env.NEXT_PUBLIC_APP_URL = "http://127.0.0.1:3000";
// Security notices must stay on this machine whatever the shell has set.
process.env.EMAIL_LIVE_ENABLED = "false";
process.env.EMAIL_OTP_SECRET = "integration-test-email-otp-secret-32";

const { getClient, withPlatformTransaction, withVerifiedTenant } = await import("@/lib/db/pool");
const { closeAnonymousPools, withTenant } = await import("@/lib/db");
const { mapDbError, dbErrorDetail } = await import("@/lib/db/errors");
const { getServerSessionContext } = await import("@/lib/auth/server");
const guards = await import("@/lib/auth/guards");
const { getMfaOverview } = await import("@/lib/auth/mfa");
const { recentEmailDeliveries } = await import("@/lib/email/resend");
const auth = await import("@/app/(auth)/actions");
const mfa = await import("@/app/(auth)/mfa-actions");
const pw = await import("@/app/(auth)/password-actions");
const settings = await import("@/app/(dashboard)/settings/actions");
const adminActions = await import("@/app/admin/actions");
const onboarding = await import("@/app/onboarding/actions");
const callback = await import("@/app/auth/callback/route");
const statusRoute = await import("@/app/api/channel-status/route");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

const db = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
type Person = { email: string; password: string; tenantId: string | null };

async function person(role: string | null): Promise<Person> {
  const id = randomUUID().slice(0, 8);
  const email = `s1c-${id}@example.test`;
  const password = `Start-pass-${id}`;
  await createAuthUser(email, password);
  if (!role) return { email, password, tenantId: null };
  // Never in Tenant #1: other suites pick their people from its member list.
  const tenantId = randomUUID();
  await db`insert into public.tenants (id, slug, name, country_code) values (${tenantId}, ${`s1c-${id}`}, 'S1C Co', 'IN')`;
  await db`insert into public.tenant_memberships (tenant_id, user_id, role)
    select ${tenantId}, id, ${role}::public.tenant_membership_role from public.users where email = ${email}`;
  return { email, password, tenantId };
}
const login = async (p: Person, secondStep = true) => (requestState.jar = await signInJar(p.email, p.password, { secondStep }));
const state = async () => (await getServerSessionContext()).mfa.state;

async function passEmailOtp(): Promise<void> {
  const { readDevEmailOtpCapture } = await import("@/lib/auth/email-otp");
  let sent = await mfa.sendEmailOtpAction();
  if (!sent.ok && sent.error === "resend_cooldown") {
    const session = await getServerSessionContext();
    await db`delete from public.user_email_otp_challenges where user_id = ${session.userId}::uuid`;
    sent = await mfa.sendEmailOtpAction();
  }
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const session = await getServerSessionContext();
  const cap = await readDevEmailOtpCapture();
  assert.ok(cap?.code, "dev email code capture missing (tmp/email-otp-dev.json)");
  assert.equal(cap.userId, session.userId, "dev email code belongs to another user");
  assert.equal(cap.sessionId, session.authSessionId, "dev email code belongs to another session");
  // `slice(0, 5) + "0"` equals the real code whenever it already ends in 0, so verify would succeed.
  const wrong = cap.code === "000000" ? "000001" : "000000";
  refused(await mfa.verifyEmailOtpAction(wrong), "invalid_code");
  assert.equal((await mfa.verifyEmailOtpAction(cap.code)).ok, true);
}

type Failure = { ok: false; error: string; detail?: string | null; fieldErrors?: Record<string, string[] | undefined> };
function refused(result: { ok: boolean }, error: string): Failure {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal((result as Failure).error, error, JSON.stringify(result));
  return result as Failure;
}
function data<T>(result: { ok: true; data: T } | { ok: false }): T {
  assert.equal(result.ok, true, JSON.stringify(result));
  return (result as { data: T }).data;
}
/** Goes through the real actions, as /mfa-setup will. */
async function enrol(p: Person, oldCode?: string): Promise<string[]> {
  const started = data(await mfa.startMfaEnrollAction({ currentPassword: p.password, code: oldCode }));
  assert.match(started.qrCode, /^data:image\/svg\+xml/);
  const { recoveryCodes } = data(await mfa.verifyMfaEnrollAction(started.factorId, totp(started.secret)));
  totpSecrets.set(p.email, started.secret);
  return recoveryCodes;
}
const code = (p: Person) => totp(totpSecrets.get(p.email)!);
const wrongCode = (p: Person) => String((Number(code(p)) + 500_000) % 1_000_000).padStart(6, "0");
const factorId = async () => (await getMfaOverview())!.factors[0]!.id;
const audit = async (action: string, email: string) =>
  db<{ status: string; actor_user_id: string | null; tenant_id: string | null; summary: string; all: string }[]>`
    select a.status, a.actor_user_id, a.tenant_id, a.summary, row_to_json(a)::text as all from public.audit_logs a, public.users u
    where u.email = ${email} and a.action = ${action} and (a.actor_user_id = u.id or a.metadata->>'user_ref' = u.id::text) order by a.created_at`;
const emails = (kind: string) => recentEmailDeliveries().filter((d) => d.kind === `security.${kind}`).length;

/** The newest reset email for this address, from the local mailbox. */
async function resetLink(email: string): Promise<URL> {
  for (let i = 0; i < 40; i++) {
    const found = (await (await fetch(`http://127.0.0.1:54324/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)).json()) as { messages: { ID: string }[] };
    if (found.messages[0]) {
      const message = (await (await fetch(`http://127.0.0.1:54324/api/v1/message/${found.messages[0].ID}`)).json()) as { HTML: string };
      const href = message.HTML.match(/href="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
      assert.ok(href, "no link in the email");
      return new URL(href);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`no email for ${email}`);
}
async function requestLink(email: string): Promise<URL> {
  assert.deepEqual(await pw.requestPasswordResetAction(email), { ok: true });
  await Promise.all(background);
  return resetLink(email);
}
/** Opens the link as a mail scanner would, twice, and then as a person who also presses "Continue". */
async function open(link: URL): Promise<string | null> {
  for (let i = 0; i < 3; i++) {
    const signedIn = (await getServerSessionContext()).userId;
    const res = await callback.GET(new Request(link));
    assert.equal(res.status, 303);
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    const location = res.headers.get("location");
    if (location !== "/reset-password/confirm") return location;
    assert.equal((await getServerSessionContext()).userId, signedIn, "opening the link signs nobody in");
    if (i === 0) requestState.jar.set("oms_reset_link", "");
  }
  return expectRedirect(pw.confirmResetLinkAction());
}

describe("account security", () => {
  before(async () => {
    await devUsers.seedDevUsers();
  });
  beforeEach(() => {
    background = [];
    requestState.jar = new CookieJar();
  });
  after(async () => {
    await getClient().end();
    await closeAnonymousPools();
    await db.end();
  });

  it("an owner finishes email verification, then may connect an optional authenticator", async () => {
    const owner = await person("tenant_admin");
    const form = new FormData();
    form.set("email", owner.email);
    form.set("password", owner.password);
    form.set("next", "/orders");
    assert.equal(await expectRedirect(auth.signInAction({}, form)), "/mfa-challenge?next=%2Forders");
    const session = await getServerSessionContext();
    assert.deepEqual([session.tenantId, session.role, session.homeTenantId], [null, null, owner.tenantId]);
    assert.equal((await audit("auth.login", owner.email))[0]?.tenant_id, owner.tenantId, "the sign-in is logged in the owner's workspace");

    assert.equal(await expectRedirect(guards.requirePagePermission("orders.view", "/orders")), "/mfa-challenge?next=%2Forders%3Ftab%3Dopen");
    assert.equal(refused(await settings.addLocationAction({ code: "X-01", name: "Nope", type: "store" }), "mfa_required").detail, "challenge");
    refused(await onboarding.acceptInvitationAction({ invitationId: randomUUID() }), "mfa_required");
    assert.equal((await statusRoute.GET()).status, 403);
    await assert.rejects(withTenant(async () => null), (err: unknown) => mapDbError(err) === "mfa_required");
    // Postgres on its own, without the checks in Node.
    await assert.rejects(withVerifiedTenant(session.accessToken!, owner.tenantId!, async () => null), (err: unknown) => mapDbError(err) === "mfa_required" && dbErrorDetail(err) === "challenge");
    refused(await mfa.regenerateRecoveryCodesAction("123456"), "mfa_required");
    refused(await mfa.recoverMfaWithCodeAction("0000-0000-0000-0000"), "recovery_code_invalid");

    await passEmailOtp();
    assert.equal(await state(), "ok");
    refused(await mfa.startMfaEnrollAction({ currentPassword: "wrong" }), "invalid_password");
    const started = data(await mfa.startMfaEnrollAction({ currentPassword: owner.password }));
    refused(await mfa.verifyMfaEnrollAction(started.factorId, String((Number(totp(started.secret)) + 500_000) % 1_000_000).padStart(6, "0")), "invalid_code");
    refused(await mfa.verifyMfaEnrollAction(randomUUID(), totp(started.secret)), "mfa_state_changed");
    const { recoveryCodes } = data(await mfa.verifyMfaEnrollAction(started.factorId, totp(started.secret)));
    assert.equal(new Set(recoveryCodes).size, 10);
    const ready = await getServerSessionContext();
    assert.deepEqual([ready.mfa.state, ready.role, ready.tenantId], ["ok", "tenant_admin", owner.tenantId]);
    await withTenant(async () => null);
    assert.equal((await getMfaOverview())?.recoveryCodesLeft, 10);

    const stored = await db<{ row: string }[]>`select row_to_json(c)::text as row from public.user_mfa_recovery_codes c join public.users u on u.id = c.user_id where u.email = ${owner.email}`;
    assert.equal(stored.length, 10);
    for (const c of recoveryCodes) assert.ok(stored.every((s) => !s.row.includes(c) && !s.row.includes(c.replaceAll("-", ""))), "only hashes are stored");
    const [wrongTry, row] = await audit("auth.mfa_enabled", owner.email);
    assert.deepEqual([wrongTry?.status, wrongTry?.tenant_id], ["failed", owner.tenantId]);
    assert.deepEqual([row?.status, row?.tenant_id, row?.actor_user_id], ["success", owner.tenantId, ready.userId]);
    assert.equal(row?.summary, "Two-step login turned on");
    data(await mfa.disableMfaAction(owner.password, totp(started.secret)));
  });

  it("the platform admin needs the code for /admin, in Node and in Postgres", async () => {
    const admin = (await devUsers.seedDevUsers()).find((u) => u.key === "admin")!;
    const p = { ...admin, tenantId: TENANT_ONE };
    await login(p, false);
    assert.equal(await state(), "challenge");
    assert.equal(await expectRedirect(guards.requirePlatformAdmin("/admin")), "/mfa-challenge?next=%2Forders%3Ftab%3Dopen");
    assert.equal(refused(await adminActions.startImpersonationAction(TENANT_ONE, "a valid reason"), "mfa_required").detail, "challenge");
    const { accessToken } = await getServerSessionContext();
    await assert.rejects(withPlatformTransaction(accessToken!, async () => null), (err: unknown) => mapDbError(err) === "mfa_required");
    refused(await mfa.startMfaEnrollAction(), "mfa_required");
    refused(await pw.changePasswordAction(admin.password, "Another-pass-1", "Another-pass-1"), "mfa_required");

    refused(await mfa.verifyMfaChallengeAction(await factorId(), "12345"), "invalid_input");
    refused(await mfa.verifyMfaChallengeAction(await factorId(), wrongCode(p)), "invalid_code");
    assert.deepEqual(await mfa.verifyMfaChallengeAction(await factorId(), ` ${code(p).slice(0, 3)} ${code(p).slice(3)} `), { ok: true });
    assert.equal((await guards.requirePlatformAdmin("/admin")).isPlatformAdmin, true);
    // The token from before the second step stays at the first step.
    await assert.rejects(withPlatformTransaction(accessToken!, async () => null), (err: unknown) => mapDbError(err) === "mfa_required");
    assert.equal((await audit("auth.mfa_challenge_failed", admin.email)).at(-1)?.status, "failed");
    assert.equal((await audit("auth.mfa_challenge_passed", admin.email)).at(-1)?.tenant_id, TENANT_ONE);
  });

  it("lost phone: one recovery code, used once, leads to a new authenticator", async () => {
    const owner = await person("tenant_admin");
    const phone = await login(owner);
    const codes = await enrol(owner);
    const oldSecret = totpSecrets.get(owner.email)!;

    await login(owner, false);
    assert.equal(await state(), "challenge");
    for (const bad of ["", "nope", "0000-0000-0000-0000"]) refused(await mfa.recoverMfaWithCodeAction(bad), "recovery_code_invalid");
    const sent = emails("recoveryCodeUsed");
    const results = await Promise.all([1, 2, 3].map(() => mfa.recoverMfaWithCodeAction(codes[0]!.toLowerCase())));
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    assert.equal((await audit("auth.mfa_recovery_used", owner.email)).filter((r) => r.status === "success").length, 1);
    assert.equal(emails("recoveryCodeUsed"), sent + 1);

    assert.equal(await state(), "challenge", "the code does not open the workspace");
    assert.equal(await expectRedirect(guards.requirePagePermission("orders.view", "/orders")), "/mfa-challenge?next=%2Forders%3Ftab%3Dopen");
    await passEmailOtp();
    const lost = requestState.jar;
    requestState.jar = phone;
    assert.notEqual(await state(), "ok", "the session on the lost phone is back at the first step");
    requestState.jar = lost;

    const fresh = await enrol(owner);
    assert.equal(await state(), "ok");
    assert.notEqual(totpSecrets.get(owner.email), oldSecret);
    // Password only: recovery and TOTP checks run at `challenge`. Completing email OTP/TOTP would make recovery `mfa_state_changed`.
    await login(owner, false);
    assert.equal(await state(), "challenge");
    refused(await mfa.recoverMfaWithCodeAction(codes[1]!), "recovery_code_invalid");
    refused(await mfa.verifyMfaChallengeAction(await factorId(), totp(oldSecret)), "invalid_code");
    data(await mfa.recoverMfaWithCodeAction(fresh[0]!));
  });

  it("new recovery codes, a new phone and turning it off all need fresh proof", async () => {
    const viewer = await person("viewer");
    await login(viewer);
    assert.equal(await state(), "ok", "a viewer may work without it");
    refused(await mfa.startMfaEnrollAction(), "invalid_input");
    refused(await mfa.startMfaEnrollAction({ currentPassword: "wrong" }), "invalid_password");
    const first = await enrol(viewer);
    refused(await mfa.startMfaEnrollAction({ currentPassword: viewer.password }), "mfa_state_changed");
    refused(await mfa.regenerateRecoveryCodesAction(wrongCode(viewer)), "invalid_code");
    const second = data(await mfa.regenerateRecoveryCodesAction(code(viewer))).recoveryCodes;
    assert.ok(second.every((c) => !first.includes(c)));
    assert.equal((await audit("auth.mfa_recovery_codes_regenerated", viewer.email)).length, 1);

    refused(await mfa.startMfaEnrollAction(), "invalid_input");
    refused(await mfa.startMfaEnrollAction({ currentPassword: "wrong", code: code(viewer) }), "invalid_password");
    const old = totpSecrets.get(viewer.email)!;
    await enrol(viewer, code(viewer));
    assert.equal((await getMfaOverview())?.factors.length, 1, "the old app is gone");
    assert.notEqual(totpSecrets.get(viewer.email), old);

    await login(viewer, false);
    assert.equal(await state(), "challenge", "turned on by choice counts as well");
    refused(await mfa.disableMfaAction(viewer.password, code(viewer)), "mfa_required");
    await login(viewer, true);
    refused(await mfa.disableMfaAction("wrong", code(viewer)), "invalid_password");
    assert.deepEqual((await audit("auth.mfa_disabled", viewer.email)).map((r) => r.status), ["failed"]);
    refused(await mfa.disableMfaAction(viewer.password, wrongCode(viewer)), "invalid_code");
    assert.deepEqual(await mfa.disableMfaAction(viewer.password, code(viewer)), { ok: true });
    assert.deepEqual(await getMfaOverview(), {
      state: "challenge",
      enrolled: false,
      roleRequired: false,
      factors: [],
      recoveryCodesLeft: null,
    });
    await passEmailOtp();
    assert.equal(await state(), "ok");
    await withTenant(async () => null);
    assert.equal((await db`select 1 from public.user_mfa_recovery_codes c join public.users u on u.id = c.user_id where u.email = ${viewer.email}`).length, 0);
    assert.deepEqual((await audit("auth.mfa_disabled", viewer.email)).map((r) => r.status), ["failed", "success"]);
  });

  it("a setup that was started but not finished dies when another one is finished", async () => {
    const viewer = await person("viewer");
    const jar = await login(viewer);
    const { data: planted, error } = await jarClient(jar).auth.mfa.enroll({ factorType: "totp", friendlyName: "planted" });
    assert.equal(error, null);
    const mine = await jarClient(jar).auth.mfa.enroll({ factorType: "totp", friendlyName: "mine" });
    data(await mfa.verifyMfaEnrollAction(mine.data!.id, totp(mine.data!.totp.secret)));
    refused(await mfa.verifyMfaEnrollAction(planted!.id, totp(planted!.totp.secret)), "mfa_state_changed");
    assert.equal((await db`select 1 from auth.mfa_factors f join auth.users u on u.id = f.user_id where u.email = ${viewer.email}`).length, 1);
  });

  it("codes cannot be guessed: the limit holds for parallel tries and new sign-ins", async () => {
    const owner = await person("tenant_admin");
    await login(owner);
    await enrol(owner);
    await login(owner, false);
    const id = await factorId();
    // Nine tries are already on the counter.
    await db`insert into app.auth_attempts (user_id, kind, attempts) select id, 'code', 9 from public.users where email = ${owner.email}
      on conflict (user_id, kind) do update set attempts = 9, window_start = now()`;
    const results = await Promise.all([1, 2, 3].map(() => mfa.verifyMfaChallengeAction(id, wrongCode(owner))));
    assert.deepEqual(results.map((r) => (r.ok ? "ok" : r.error)).sort(), ["invalid_code", "rate_limited", "rate_limited"]);
    await login(owner, false);
    refused(await mfa.verifyMfaChallengeAction(id, code(owner)), "rate_limited");
    assert.equal(await state(), "challenge");
  });

  it("change password: every role, with the current one, and other devices are signed out", async () => {
    for (const role of ["sales_rep", "warehouse_staff", "viewer", null]) {
      const p = await person(role);
      const other = await login(p);
      await login(p);
      const next = `Changed-pass-${randomUUID().slice(0, 8)}`;
      refused(await pw.changePasswordAction("wrong", next, next), "invalid_password");
      assert.deepEqual(refused(await pw.changePasswordAction(p.password, "short", "short"), "invalid_input").fieldErrors?.newPassword, ["password_too_short", "password_needs_mix"]);
      const sent = emails("passwordChanged");
      assert.deepEqual(await pw.changePasswordAction(p.password, next, next), { ok: true }, String(role));
      assert.equal(emails("passwordChanged"), sent + 1);
      assert.ok((await getServerSessionContext()).userId, "this device stays signed in");
      const here = requestState.jar;
      requestState.jar = other;
      assert.equal((await getServerSessionContext()).userId, null, "the other one does not");
      requestState.jar = here;
      const rows = await audit("auth.password_changed", p.email);
      assert.deepEqual(rows.map((r) => r.status), ["failed", "success"]);
      assert.equal(rows[1]?.actor_user_id !== null, role !== null, "actor-bound inside a workspace");
      for (const r of rows) assert.ok(!r.all.includes(next) && !r.all.includes(p.password) && r.summary !== "[redacted]", r.all);
      await signInJar(p.email, next);
    }
    requestState.jar = new CookieJar();
    refused(await pw.changePasswordAction("a", "Changed-pass-1", "Changed-pass-1"), "session_invalid");
  });

  it("change password: no answer from Auth is not reported as nothing changed", async () => {
    const p = await person("viewer");
    await login(p);
    const next = `Changed-pass-${randomUUID().slice(0, 8)}`;
    const sent = emails("passwordUnconfirmed");
    const realFetch = globalThis.fetch;
    // Auth makes the change, but its answer is lost.
    globalThis.fetch = async (input, init) => {
      const response = await realFetch(input, init);
      const lost = init?.method === "PUT" && String(input instanceof Request ? input.url : input).includes("/auth/v1/user");
      return lost ? new Response("", { status: 504 }) : response;
    };
    try {
      refused(await pw.changePasswordAction(p.password, next, next), "password_unconfirmed");
    } finally {
      globalThis.fetch = realFetch;
    }
    const rows = await audit("auth.password_changed", p.email);
    assert.deepEqual(rows.map((r) => [r.status, r.summary]), [["failed", "Change of sign-in details not confirmed; it may have happened"]]);
    assert.equal(emails("passwordUnconfirmed"), sent + 1);
    await signInJar(p.email, next);
  });

  it("forgot password: the same answer for everyone, and one new password per link", async () => {
    const viewer = await person("viewer");
    const unknown = `nobody-${randomUUID()}@example.test`;
    assert.deepEqual(await pw.requestPasswordResetAction(unknown), { ok: true });
    refused(await pw.requestPasswordResetAction("not an address"), "invalid_input");
    const old = await login(viewer);
    requestState.jar = new CookieJar();
    const link = await requestLink(` ${viewer.email.toUpperCase()} `);
    assert.equal(link.origin + link.pathname, "http://127.0.0.1:3000/auth/callback");
    const logged = await db<{ all: string }[]>`select row_to_json(a)::text as all from public.audit_logs a where action = 'auth.password_reset_requested' and created_at > now() - interval '1 minute'`;
    assert.ok(logged.length >= 2 && logged.every((r) => !r.all.includes("nobody-") && !r.all.includes(viewer.email)), "addresses are logged as hashes");

    assert.equal(await open(link), "/reset-password");
    assert.equal((await audit("auth.login", viewer.email)).at(-1)?.status, "success");
    const next = `Reset-pass-${randomUUID().slice(0, 8)}`;
    refused(await pw.completePasswordResetAction(next, "different"), "invalid_input");
    // A password Supabase refuses must not use up the link.
    assert.deepEqual(refused(await pw.completePasswordResetAction(viewer.password, viewer.password), "invalid_input").fieldErrors, { newPassword: ["password_same"] });
    assert.deepEqual(await pw.completePasswordResetAction(next, next), { ok: true });
    assert.equal((await audit("auth.password_reset_completed", viewer.email)).length, 1);
    refused(await pw.completePasswordResetAction("Second-pass-12", "Second-pass-12"), "recovery_link_invalid");
    requestState.jar = old;
    assert.equal((await getServerSessionContext()).userId, null, "older sessions are ended");

    requestState.jar = new CookieJar();
    assert.equal(await open(link), "/forgot-password?error=link_invalid", "a link works once");
    requestState.jar = await signInJar(viewer.email, next);
    refused(await pw.completePasswordResetAction("Third-pass-123", "Third-pass-123"), "recovery_link_invalid");
  });

  it("forgot password with two-step login: the mailbox alone is not enough", async () => {
    const owner = await person("tenant_admin");
    await login(owner);
    const codes = await enrol(owner);
    requestState.jar = new CookieJar();
    assert.equal(await open(await requestLink(owner.email)), "/mfa-challenge?next=%2Freset-password");
    refused(await pw.completePasswordResetAction("Stolen-mail-12", "Stolen-mail-12"), "mfa_required");
    refused(await mfa.recoverMfaWithCodeAction(codes[0]!), "recovery_needs_password");
    assert.deepEqual(await mfa.verifyMfaChallengeAction(await factorId(), code(owner)), { ok: true });
    assert.deepEqual(await pw.completePasswordResetAction("Proper-pass-12", "Proper-pass-12"), { ok: true });
    assert.equal(await state(), "ok");
  });

  it("the callback takes Supabase's own link as well, and refuses everything else", async () => {
    const viewer = await person("viewer");
    const { error } = await jarClient(requestState.jar).auth.resetPasswordForEmail(viewer.email, { redirectTo: "http://127.0.0.1:3000/auth/callback" });
    assert.equal(error, null);
    const token = (await resetLink(viewer.email)).searchParams.get("token_hash")!;
    const verify = new URL(`${process.env.SUPABASE_URL}/auth/v1/verify`);
    verify.search = String(new URLSearchParams({ token, type: "recovery", redirect_to: "http://127.0.0.1:3000/auth/callback" }));
    const hop = new URL((await fetch(verify, { redirect: "manual" })).headers.get("location")!);
    assert.ok(hop.searchParams.get("code"), hop.href);
    const withNext = new URL(hop);
    withNext.searchParams.set("next", "https://evil.test/");

    const mine = requestState.jar;
    requestState.jar = new CookieJar();
    assert.equal(await open(withNext), "/forgot-password?error=link_invalid", "another browser has no verifier");
    requestState.jar = mine;
    assert.equal(await open(withNext), "/reset-password", "a foreign address is ignored");
    assert.deepEqual(await pw.completePasswordResetAction("From-code-1234", "From-code-1234"), { ok: true });

    requestState.jar = new CookieJar();
    for (const query of ["", "?token_hash=abc&type=recovery", `?token_hash=${"a".repeat(56)}&type=recovery`, `?token_hash=${"a".repeat(56)}&type=email`, "?code=%0d%0aSet-Cookie"]) {
      assert.equal(await open(new URL(`http://127.0.0.1:3000/auth/callback${query}`)), "/forgot-password?error=link_invalid", query);
    }
    assert.equal(requestState.jar.getAll().length, 0);
  });
});
