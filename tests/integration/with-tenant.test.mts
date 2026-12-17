/**
 * Integration: the real `withTenant()` against real Supabase Auth sessions on the local stack.
 *
 * Only `next/headers` `cookies()` is replaced (with an in-memory cookie jar) — everything else
 * is production code: @supabase/ssr sign-in writes the auth cookies, `getServerSessionContext()`
 * verifies them (getClaims / JWKS), Postgres re-verifies the token and binds it to a live
 * auth session, derives tenant + role from tenant_memberships, and RLS applies as app_runtime.
 *
 * Run: npm run test:integration   (wraps scripts/local-env.mjs + scripts/dev-users.mjs)
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";

import { createServerClient } from "@supabase/ssr";
import { sql } from "drizzle-orm";

type Cookie = { name: string; value: string };

class CookieJar {
  private jar = new Map<string, string>();
  getAll(): Cookie[] {
    return [...this.jar].map(([name, value]) => ({ name, value }));
  }
  get(name: string): Cookie | undefined {
    const value = this.jar.get(name);
    return value === undefined ? undefined : { name, value };
  }
  set(name: string, value: string): void {
    if (value === "") this.jar.delete(name);
    else this.jar.set(name, value);
  }
  clone(): CookieJar {
    const copy = new CookieJar();
    for (const c of this.getAll()) copy.set(c.name, c.value);
    return copy;
  }
}

let activeJar = new CookieJar();
mock.module("next/headers", {
  namedExports: {
    cookies: async () => activeJar,
    headers: async () => new Headers(),
  },
});

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const SANDBOX_TENANT = "b0000000-0000-4000-8000-000000000002";

const { withTenant, withVerifiedTenant, NoTenantSessionError } = await import("@/lib/db");
const { getServerSessionContext, ACTIVE_TENANT_COOKIE } = await import("@/lib/auth/server");
const { logAction } = await import("@/lib/audit/log-action");
const { mapDbError } = await import("@/lib/db/errors");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

let credentials: Map<string, { email: string; password: string }>;

async function signIn(key: string): Promise<CookieJar> {
  const cred = credentials.get(key);
  assert.ok(cred, `unknown dev user ${key}`);
  const jar = new CookieJar();
  const client = createServerClient(process.env.SUPABASE_URL!, process.env.SUPABASE_PUBLISHABLE_KEY!, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => list.forEach(({ name, value }) => jar.set(name, value)),
    },
  });
  const { error } = await client.auth.signInWithPassword(cred);
  assert.equal(error, null, `sign-in failed for ${key}`);
  return jar;
}

/** Copy of `jar` whose Supabase auth cookie (possibly chunked) carries `token` instead. */
function withAccessToken(jar: CookieJar, token: string): CookieJar {
  const authCookies = jar
    .getAll()
    .filter((c) => /^sb-.+-auth-token(\.\d+)?$/.test(c.name))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
  assert.ok(authCookies.length > 0, "no Supabase auth cookie");
  const baseName = authCookies[0]!.name.replace(/\.\d+$/, "");
  const raw = authCookies.map((c) => c.value).join("");
  const json = raw.startsWith("base64-") ? Buffer.from(raw.slice(7), "base64url").toString("utf8") : raw;
  const session = JSON.parse(json) as Record<string, unknown>;
  const copy = new CookieJar();
  for (const c of jar.getAll()) if (!authCookies.includes(c)) copy.set(c.name, c.value);
  copy.set(baseName, `base64-${Buffer.from(JSON.stringify({ ...session, access_token: token })).toString("base64url")}`);
  return copy;
}

async function accessToken(jar: CookieJar): Promise<string> {
  activeJar = jar;
  const session = await getServerSessionContext();
  assert.ok(session.accessToken, "expected a verified session");
  return session.accessToken;
}

function sqlstate(err: unknown): string | undefined {
  let cur: unknown = err;
  while (cur && typeof cur === "object") {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

describe("withTenant() with real Supabase sessions", () => {
  let adminJar: CookieJar;

  before(async () => {
    const users = await devUsers.seedDevUsers();
    credentials = new Map(users.map((u) => [u.key, { email: u.email, password: u.password }]));
    adminJar = await signIn("admin");
  });

  after(async () => {
    const { getClient } = await import("@/lib/db/pool");
    await getClient().end({ timeout: 5 });
  });

  it("derives tenant, role, and DB role from the verified session (never from input)", async () => {
    activeJar = adminJar;
    const session = await getServerSessionContext();
    assert.equal(session.tenantId, TENANT_ONE);
    assert.equal(session.role, "tenant_admin");
    assert.equal(session.isPlatformAdmin, true);

    const ctx = await withTenant(async (tx) => {
      const rows = await tx.execute<{ db_role: string; tenant: string; role: string; user_id: string }>(sql`
        select current_user as db_role, app.current_tenant_id()::text as tenant,
               app.current_role()::text as role, app.current_app_user_id()::text as user_id`);
      return rows[0];
    });
    assert.deepEqual(ctx, { db_role: "app_runtime", tenant: TENANT_ONE, role: "tenant_admin", user_id: session.userId });
  });

  it("RLS limits every read to the active tenant", async () => {
    activeJar = adminJar;
    const r = await withTenant(async (tx) => {
      const [t] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from public.tenants`);
      const [o] = await tx.execute<{ n: number; foreign: number }>(sql`
        select count(*)::int as n, count(*) filter (where tenant_id <> app.current_tenant_id())::int as foreign
        from public.orders`);
      const [p] = await tx.execute<{ n: number }>(
        sql`select count(*)::int as n from public.products where tenant_id = ${SANDBOX_TENANT}::uuid`
      );
      return { tenants: t?.n, orders: o?.n, foreignOrders: o?.foreign, sandboxProducts: p?.n };
    });
    assert.equal(r.tenants, 1);
    assert.ok((r.orders ?? 0) > 100, "seeded Tenant #1 orders visible");
    assert.equal(r.foreignOrders, 0);
    assert.equal(r.sandboxProducts, 0);
  });

  it("blocks cross-tenant writes even with an explicit tenant_id", async () => {
    activeJar = adminJar;
    await assert.rejects(
      withTenant((tx) =>
        tx.execute(sql`insert into public.warehouses (tenant_id, code, name)
                       values (${SANDBOX_TENANT}::uuid, 'X-HACK', 'Cross tenant')`)
      ),
      (err: unknown) => sqlstate(err) === "42501"
    );
  });

  it("ignores an active-tenant cookie for a workspace the user does not belong to", async () => {
    const jar = adminJar.clone();
    jar.set(ACTIVE_TENANT_COOKIE, SANDBOX_TENANT);
    activeJar = jar;
    const session = await getServerSessionContext();
    assert.equal(session.tenantId, TENANT_ONE);
    // And the DB refuses the foreign tenant outright when asked directly.
    await assert.rejects(
      withVerifiedTenant(session.accessToken!, SANDBOX_TENANT, async () => "unreachable"),
      (err: unknown) => sqlstate(err) !== undefined
    );
  });

  it("logAction() commits with the transaction and disappears on rollback", async () => {
    activeJar = adminJar;
    const marker = `itest-${Date.now()}`;
    const id = await withTenant(async (tx) => {
      await logAction(tx, {
        action: "settings.updated",
        entityType: "integration_test",
        entityId: marker,
        summary: "integration test commit",
      });
      const [row] = await tx.execute<{ id: string }>(
        sql`select id::text from public.audit_logs where entity_id = ${marker}`
      );
      return row?.id;
    });
    assert.ok(id);

    const rolledBack = `${marker}-rb`;
    await assert.rejects(
      withTenant(async (tx) => {
        await logAction(tx, { action: "settings.updated", entityType: "integration_test", entityId: rolledBack });
        throw new Error("boom");
      }),
      /boom/
    );
    const seen = await withTenant(async (tx) => {
      const rows = await tx.execute<{ entity_id: string; actor: string; tenant: string }>(sql`
        select entity_id, actor_user_id::text as actor, tenant_id::text as tenant
        from public.audit_logs where entity_id in (${marker}, ${rolledBack})`);
      return rows;
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.entity_id, marker);
    assert.equal(seen[0]?.tenant, TENANT_ONE);
  });

  it("enforces role inside Postgres: sales_rep cannot invite members", async () => {
    const jar = await signIn("sales");
    activeJar = jar;
    const session = await getServerSessionContext();
    assert.equal(session.role, "sales_rep");
    await assert.rejects(
      withTenant((tx) => tx.execute(sql`select app.rpc_member_invite('x@example.test', 'viewer')`)),
      (err: unknown) => mapDbError(err) === "forbidden"
    );
  });

  it("Node layer: a cookie carrying a forged-signature token yields no session", async () => {
    const token = await accessToken(adminJar);
    const [h, p] = token.split(".");
    activeJar = withAccessToken(adminJar, `${h}.${p}.${"A".repeat(86)}`);
    const session = await getServerSessionContext();
    assert.equal(session.userId, null);
    await assert.rejects(withTenant(async () => "unreachable"), NoTenantSessionError);
  });

  it("DB layer: a forged token for another user is rejected by the live-session binding", async () => {
    // ES256 signatures cannot be checked in plpgsql (KNOWN BOUNDARY); Postgres instead requires
    // (sub, session_id) to match a live auth.sessions row. Swapping `sub` must fail.
    const adminToken = await accessToken(adminJar);
    const opsToken = await accessToken(await signIn("ops"));
    const [h, p, s] = adminToken.split(".");
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString("utf8")) as Record<string, unknown>;
    const opsSub = (JSON.parse(Buffer.from(opsToken.split(".")[1]!, "base64url").toString("utf8")) as { sub: string }).sub;
    const forgedPayload = Buffer.from(JSON.stringify({ ...claims, sub: opsSub })).toString("base64url");
    await assert.rejects(
      withVerifiedTenant(`${h}.${forgedPayload}.${s}`, TENANT_ONE, async () => "unreachable"),
      (err: unknown) => sqlstate(err) === "28000"
    );
  });

  it("rejects a token after its session is revoked (sign-out)", async () => {
    const jar = await signIn("ops");
    const token = await accessToken(jar);
    const stale = jar.clone();

    const client = createServerClient(process.env.SUPABASE_URL!, process.env.SUPABASE_PUBLISHABLE_KEY!, {
      cookies: {
        getAll: () => jar.getAll(),
        setAll: (list) => list.forEach(({ name, value }) => jar.set(name, value)),
      },
    });
    await client.auth.signOut({ scope: "local" });

    // Signature + exp are still valid, but the auth.sessions row is gone.
    await assert.rejects(
      withVerifiedTenant(token, TENANT_ONE, async () => "unreachable"),
      (err: unknown) => sqlstate(err) === "28000"
    );
    activeJar = stale;
    const session = await getServerSessionContext();
    assert.equal(session.userId, null);
    await assert.rejects(withTenant(async () => "unreachable"), NoTenantSessionError);
  });
});
