/**
 * Integration: automatic sign-out after inactivity, against the local stack with real Supabase sessions.
 * Activity keeps a session, background checks do not, an idle session is refused and ended exactly once with one
 * audit row, and an account with an unconfirmed email cannot create a workspace.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";

import { createAuthUser, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.42", "x-oms-path": "/orders?tab=open" }),
  },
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

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";

const { getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools, withTenant } = await import("@/lib/db");
const { mapDbError } = await import("@/lib/db/errors");
const { getServerSessionContext, isEmailConfirmed } = await import("@/lib/auth/server");
const guards = await import("@/lib/auth/guards");
const { requirePagePermission } = guards;
const activityRoute = await import("@/app/api/session/activity/route");
const idleRoute = await import("@/app/api/session/idle/route");
const statusRoute = await import("@/app/api/channel-status/route");
const pollRoute = await import("@/app/api/notifications/poll/route");
const ordersExport = await import("@/app/(dashboard)/orders/export/route");
const onboarding = await import("@/app/onboarding/actions");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
let ops: { email: string; password: string };

/** Signs in again and returns the login session's id. */
async function signIn(): Promise<string> {
  requestState.jar = await signInJar(ops.email, ops.password);
  const { accessToken } = await getServerSessionContext();
  assert.ok(accessToken);
  return (JSON.parse(Buffer.from(accessToken.split(".")[1]!, "base64url").toString()) as { session_id: string }).session_id;
}

async function age(sessionId: string, minutes: number): Promise<void> {
  await admin`update auth.sessions set created_at = now() - ${minutes}::int * interval '1 minute' where id = ${sessionId}`;
  await admin`update app.session_activity set last_active_at = now() - ${minutes}::int * interval '1 minute' where session_id = ${sessionId}`;
}

const lastActive = async (id: string) =>
  (await admin<{ at: Date }[]>`select last_active_at as at from app.session_activity where session_id = ${id}`)[0]?.at.getTime();
const idleRows = async () =>
  (await admin<{ n: number }[]>`
    select count(*)::int as n from public.audit_logs
    where tenant_id = ${TENANT_ONE} and action = 'auth.logout' and metadata->>'reason' = 'inactivity'`)[0]!.n;

describe("automatic sign-out after inactivity", () => {
  before(async () => {
    const all = await devUsers.seedDevUsers();
    ops = all.find((u) => u.key === "ops")!;
  });
  after(async () => {
    await getClient().end();
    await closeAnonymousPools();
    await admin.end();
  });

  it("activity moves the clock; background checks do not", async () => {
    const id = await signIn();
    const res = await activityRoute.POST();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { idleTimeoutSeconds: 7200 });

    await age(id, 100);
    const before = await lastActive(id);
    assert.equal((await statusRoute.GET()).status, 200);
    assert.equal((await pollRoute.GET(new Request("http://localhost/api/notifications/poll?after=0"))).status, 200);
    await requirePagePermission("orders.view", "/orders");
    assert.equal(await lastActive(id), before, "checks and page renders are not activity");

    assert.equal((await activityRoute.POST()).status, 200);
    assert.ok((await lastActive(id))! > before!);
  });

  it("the browser cannot end a session that is in use", async () => {
    await signIn();
    await activityRoute.POST();
    assert.deepEqual(await (await idleRoute.POST()).json(), { signedOut: false });
    assert.ok((await getServerSessionContext()).userId, "still signed in");
  });

  it("an idle session is refused, ended once and audited once, however many requests find it", async () => {
    const id = await signIn();
    await activityRoute.POST();
    await age(id, 130);
    const rows = await idleRows();
    const sessions = await Promise.all([getServerSessionContext(), getServerSessionContext(), getServerSessionContext()]);
    assert.ok(sessions.every((s) => s.userId === null && s.accessToken === null));
    assert.ok(sessions.some((s) => s.endedByInactivity));
    assert.equal(await idleRows(), rows + 1);
    assert.equal((await admin`select 1 from auth.sessions where id = ${id}`).length, 0, "refresh tokens are gone too");
    assert.equal((await activityRoute.POST()).status, 401, "nothing revives it");
    // A check that was half way when the session ended gets the same answer, not an error 500.
    await assert.rejects(withTenant(async () => null), (err: unknown) => mapDbError(err) === "session_invalid");
  });

  it("a page request after the limit goes to sign-in with the way back and the reason", async () => {
    const id = await signIn();
    await age(id, 130);
    await assert.rejects(requirePagePermission("orders.view", "/orders"), (err: unknown) => {
      assert.ok(err instanceof RedirectSignal);
      assert.equal(err.url, "/sign-in?next=%2Forders%3Ftab%3Dopen&reason=idle");
      return true;
    });
  });

  it("the browser's countdown ends it at the limit and drops the sign-in cookies", async () => {
    const id = await signIn();
    await age(id, 120);
    const rows = await idleRows();
    assert.deepEqual(await (await idleRoute.POST()).json(), { signedOut: true });
    assert.equal(await idleRows(), rows + 1);
    assert.deepEqual(requestState.jar.getAll().filter((c) => c.name.startsWith("sb-")), []);
    assert.equal((await idleRoute.POST()).status, 200, "a second tab gets the same answer");
    assert.equal(await idleRows(), rows + 1);
  });

  it("when Auth does not answer, nothing is ended behind the log's back", async () => {
    const id = await signIn();
    await age(id, 130);
    const rows = await idleRows();
    const real = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(new TypeError("fetch failed"));
    try {
      const { status } = await idleRoute.POST();
      const alive = (await admin`select 1 from auth.sessions where id = ${id}`).length === 1;
      // Either it was ended in Postgres with its audit row, or not at all.
      assert.equal(await idleRows(), rows + (alive ? 0 : 1));
      assert.equal(status, alive ? 503 : 200);
    } finally {
      globalThis.fetch = real;
    }
  });

  it("when Auth does not answer, checks, downloads and the admin guard say so and log no denial", async () => {
    await signIn();
    // An access token that has run out has to be renewed at Auth, which is down.
    const parts = requestState.jar.getAll().filter((c) => /^sb-.*-auth-token(\.\d+)?$/.test(c.name)).sort((a, b) => a.name.localeCompare(b.name));
    const session = JSON.parse(Buffer.from(parts.map((c) => c.value).join("").replace(/^base64-/, ""), "base64url").toString()) as { expires_at: number };
    const denials = async () => (await admin<{ n: number }[]>`select count(*)::int as n from public.audit_logs where action = 'auth.access_denied'`)[0]!.n;
    for (const c of parts) requestState.jar.delete(c.name);
    requestState.jar.set(parts[0]!.name.replace(/\.\d+$/, ""), `base64-${Buffer.from(JSON.stringify({ ...session, expires_at: 1 })).toString("base64url")}`);
    const before = await denials();
    const real = globalThis.fetch;
    globalThis.fetch = () => Promise.reject(new TypeError("fetch failed"));
    try {
      const [status, poll] = await Promise.all([statusRoute.GET(), pollRoute.GET(new Request("http://localhost/api/notifications/poll?after=0"))]);
      assert.equal(status.status, 503);
      assert.equal(poll.status, 503);
      assert.deepEqual(await poll.json(), { error: "auth_unavailable" });
      const download = await ordersExport.GET(new Request("http://localhost/orders/export"));
      assert.equal(download.status, 503);
      assert.equal(await download.text(), "Service unavailable");
      assert.deepEqual(await guards.guardPlatformAdmin("admin.test"), { ok: false, failure: { ok: false, error: "auth_unavailable" } });
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(await denials(), before);
  });

  it("the channel status check of a role without sync logs writes no denial row", async () => {
    const viewer = (await devUsers.seedDevUsers()).find((u) => u.key === "viewer")!;
    requestState.jar = await signInJar(viewer.email, viewer.password);
    const denials = async () => (await admin<{ n: number }[]>`select count(*)::int as n from public.audit_logs where action = 'auth.access_denied'`)[0]!.n;
    const before = await denials();
    for (let i = 0; i < 3; i++) {
      const res = await statusRoute.GET();
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { syncHealth: unknown }).syncHealth, null);
    }
    assert.equal(await denials(), before);
  });

  it("an unconfirmed email cannot create a workspace", async () => {
    const email = `unconfirmed-${randomUUID()}@example.test`;
    const password = `U-${randomUUID()}`;
    await createAuthUser(email, password);
    requestState.jar = await signInJar(email, password);
    assert.equal(await isEmailConfirmed(), true);
    await admin`update auth.users set email_confirmed_at = null where email = ${email}`;
    assert.equal(await isEmailConfirmed(), false);
    const result = await onboarding.completeOnboardingAction({
      idempotencyKey: randomUUID(), businessName: "Nope", legalName: "", countryCode: "IN", baseCurrency: "INR", timezone: "Asia/Kolkata",
      weightUnit: "kg", dimensionUnit: "cm", taxRegime: "IN_GST", taxProfileName: "", taxId: "", pricesIncludeTax: true,
      locationType: "warehouse", locationCode: "WH-01", locationName: "Main", locationCity: "", locationPostalCode: "", channelMode: "skip",
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, "email_not_confirmed");
  });

  it("the secret key reads files but no business data", async () => {
    const client = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
    for (const table of ["orders", "products", "users", "audit_logs"]) {
      const { data, error } = await client.from(table).select("*").limit(1);
      assert.equal(data, null, table);
      assert.equal(error?.code, "42501", table);
    }
    const path = `${TENANT_ONE}/${randomUUID()}.png`;
    const bucket = client.storage.from("product-images");
    assert.equal((await bucket.upload(path, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { contentType: "image/png" })).error, null);
    assert.ok((await bucket.createSignedUrl(path, 60)).data?.signedUrl);
    assert.equal((await bucket.remove([path])).error, null);
  });
});
