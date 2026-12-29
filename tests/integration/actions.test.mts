/**
 * Integration: Phase 2 server actions end-to-end against the local stack with real Supabase
 * sessions. Only Next's request plumbing is stubbed (cookies/headers, revalidatePath,
 * redirect); auth verification, RBAC, RPCs, RLS, quotas, storage, and same-transaction
 * action logging all run for real.
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";

import { sql } from "drizzle-orm";

import { connectAuthenticator, createAuthUser, expectRedirect, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }),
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
const SANDBOX_TENANT = "b0000000-0000-4000-8000-000000000002";

const { withVerifiedTenant, getClient } = await import("@/lib/db/pool");
const { getServerSessionContext } = await import("@/lib/auth/server");
const team = await import("@/app/(dashboard)/settings/team/actions");
const settings = await import("@/app/(dashboard)/settings/actions");
const shell = await import("@/app/(dashboard)/actions");
const billing = await import("@/app/(dashboard)/settings/billing/actions");
const tenantQueries = await import("@/lib/tenant/queries");
const onboarding = await import("@/app/onboarding/actions");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

let creds: Map<string, { email: string; password: string }>;

async function as(key: string): Promise<void> {
  const c = creds.get(key);
  assert.ok(c);
  requestState.jar = await signInJar(c.email, c.password);
}

/** Read audit rows of the active tenant through a verified admin session. */
async function auditRows(tenantId: string, action: string, entityId?: string) {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, tenantId, (tx) =>
    tx.execute<{ action: string; status: string; entity_id: string | null; actor: string | null }>(sql`
      select action, status, entity_id, actor_user_id::text as actor from public.audit_logs
      where action = ${action} ${entityId ? sql`and entity_id = ${entityId}` : sql``}
      order by created_at desc limit 5`)
  );
}

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

function brandingForm(extra: Record<string, string | Blob> = {}): FormData {
  const fd = new FormData();
  fd.set("name", "Tenant #1 — Founder");
  fd.set("accentColor", "#0f172a");
  fd.set("invoiceFooter", "");
  fd.set("quoteFooter", "");
  for (const [k, v] of Object.entries(extra)) fd.set(k, v);
  return fd;
}

describe("Phase 2 server actions (real sessions, real DB)", () => {
  before(async () => {
    const users = await devUsers.seedDevUsers();
    creds = new Map(users.map((u) => [u.key, { email: u.email, password: u.password }]));
  });
  after(async () => {
    await getClient().end({ timeout: 5 });
  });

  it("team: invite → revoke, each with a same-transaction audit row; non-admins denied", async () => {
    await as("admin");
    const email = `invitee-${Date.now()}@example.test`;
    assert.deepEqual(await team.inviteMemberAction({ email, role: "viewer" }), { ok: true });
    const invited = await auditRows(TENANT_ONE, "member.invited");
    assert.ok(invited.length > 0);

    const session = await getServerSessionContext();
    const [inv] = await withVerifiedTenant(session.accessToken!, TENANT_ONE, (tx) =>
      tx.execute<{ id: string }>(sql`select id::text from public.tenant_invitations where email = ${email}`)
    );
    assert.ok(inv);
    assert.deepEqual(await team.revokeInvitationAction({ id: inv.id }), { ok: true });
    assert.equal((await auditRows(TENANT_ONE, "member.invitation_revoked", inv.id)).length, 1);

    await as("ops");
    const denied = await team.inviteMemberAction({ email: "x@example.test", role: "tenant_admin" });
    assert.equal(denied.ok ? "ok" : denied.error, "forbidden");
  });

  it("team: role change is audited; self role change and bad input are rejected", async () => {
    await as("admin");
    const session = await getServerSessionContext();
    const members = await withVerifiedTenant(session.accessToken!, TENANT_ONE, (tx) =>
      tx.execute<{ id: string; email: string }>(sql`
        select tm.id::text, u.email from public.tenant_memberships tm join public.users u on u.id = tm.user_id`)
    );
    const viewer = members.find((m) => m.email === "viewer@founder.test");
    const self = members.find((m) => m.email === "admin@founder.test");
    assert.ok(viewer && self);

    assert.deepEqual(await team.changeMemberRoleAction({ membershipId: viewer.id, role: "sales_rep" }), { ok: true });
    assert.equal((await auditRows(TENANT_ONE, "member.role_changed", viewer.id)).length > 0, true);
    assert.deepEqual(await team.changeMemberRoleAction({ membershipId: viewer.id, role: "viewer" }), { ok: true });

    const selfChange = await team.changeMemberRoleAction({ membershipId: self.id, role: "viewer" });
    assert.equal(selfChange.ok ? "ok" : selfChange.error, "forbidden");
    const bad = await team.changeMemberRoleAction({ membershipId: viewer.id, role: "super_admin" as "viewer" });
    assert.equal(bad.ok ? "ok" : bad.error, "invalid_input");
  });

  it("invitations: accept requires the invited (confirmed) email; remove is audited", async () => {
    const suffix = Date.now();
    const joinerEmail = `joiner-${suffix}@example.test`;
    const password = `Joiner-${suffix}-pw`;
    await createAuthUser(joinerEmail, password);

    await as("admin");
    assert.deepEqual(await team.inviteMemberAction({ email: `someone-else-${suffix}@example.test`, role: "viewer" }), { ok: true });
    assert.deepEqual(await team.inviteMemberAction({ email: joinerEmail, role: "viewer" }), { ok: true });
    const adminSession = await getServerSessionContext();
    const invites = await withVerifiedTenant(adminSession.accessToken!, TENANT_ONE, (tx) =>
      tx.execute<{ id: string; email: string }>(sql`
        select id::text, email from public.tenant_invitations
        where email in (${joinerEmail}, ${`someone-else-${suffix}@example.test`})`)
    );
    const mine = invites.find((i) => i.email === joinerEmail)!;
    const theirs = invites.find((i) => i.email !== joinerEmail)!;

    requestState.jar = await signInJar(joinerEmail, password);
    const wrong = await onboarding.acceptInvitationAction({ invitationId: theirs.id });
    assert.equal(wrong.ok ? "ok" : wrong.error, "not_found");
    assert.equal(await expectRedirect(onboarding.acceptInvitationAction({ invitationId: mine.id })), "/dashboard");
    const joined = await getServerSessionContext();
    assert.equal(joined.tenantId, TENANT_ONE);
    assert.equal(joined.role, "viewer");

    await as("admin");
    const [membership] = await withVerifiedTenant(adminSession.accessToken!, TENANT_ONE, (tx) =>
      tx.execute<{ id: string }>(sql`
        select tm.id::text from public.tenant_memberships tm join public.users u on u.id = tm.user_id
        where u.email = ${joinerEmail}`)
    );
    assert.ok(membership);
    assert.deepEqual(await team.removeMemberAction({ membershipId: membership.id }), { ok: true });
    assert.equal((await auditRows(TENANT_ONE, "member.removed", membership.id)).length, 1);
    assert.deepEqual(await team.revokeInvitationAction({ id: theirs.id }), { ok: true });
  });

  it("workspace switch to a non-member tenant is denied and logged", async () => {
    await as("admin");
    const result = await shell.switchWorkspaceAction({ tenantId: SANDBOX_TENANT });
    assert.equal(result.ok ? "ok" : result.error, "forbidden");
    const rows = await auditRows(TENANT_ONE, "auth.access_denied");
    assert.ok(rows.some((r) => r.entity_id?.startsWith(`workspace.switch:${SANDBOX_TENANT}`)));
  });

  it("notifications: mark-all-read writes per-user receipts and is action-logged with its count", async () => {
    await as("admin");
    const session = await getServerSessionContext();
    const unreadSql = sql`select count(*)::int as unread from public.notifications n
      where not exists (select 1 from public.notification_reads r where r.tenant_id = n.tenant_id and r.notification_id = n.id)`;
    const [{ unread }] = await withVerifiedTenant(session.accessToken!, TENANT_ONE, (tx) => tx.execute<{ unread: number }>(unreadSql));
    assert.deepEqual(await shell.markNotificationsReadAction(), { ok: true });
    if (unread > 0) assert.ok((await auditRows(TENANT_ONE, "notification.read_all")).length > 0);
    const [{ unread: after }] = await withVerifiedTenant(session.accessToken!, TENANT_ONE, (tx) => tx.execute<{ unread: number }>(unreadSql));
    assert.equal(after, 0);
    // Receipts are per user: another member still sees their own unread alerts.
    await as("ops");
    const ops = await getServerSessionContext();
    const [{ unread: opsUnread }] = await withVerifiedTenant(ops.accessToken!, TENANT_ONE, (tx) => tx.execute<{ unread: number }>(unreadSql));
    if (unread > 0) assert.ok(opsUnread > 0);
  });

  it("branding: non-admin denied, fake image rejected by magic bytes, real PNG stored privately", async () => {
    await as("ops");
    const denied = await settings.updateBrandingAction(brandingForm());
    assert.equal(denied.ok ? "ok" : denied.error, "forbidden");

    await as("admin");
    const fake = new File([Buffer.from("<svg onload=alert(1)>")], "logo.png", { type: "image/png" });
    const rejected = await settings.updateBrandingAction(brandingForm({ logo: fake }));
    assert.equal(rejected.ok, false);
    assert.deepEqual(!rejected.ok && rejected.fieldErrors?.logo, ["unsupported_type"]);

    const png = new File([PNG_1x1], "logo.png", { type: "image/png" });
    assert.deepEqual(await settings.updateBrandingAction(brandingForm({ logo: png })), { ok: true });
    const session = await getServerSessionContext();
    const [row] = await withVerifiedTenant(session.accessToken!, TENANT_ONE, (tx) =>
      tx.execute<{ logo_path: string | null }>(sql`select logo_path from public.tenants`)
    );
    assert.match(row?.logo_path ?? "", new RegExp(`^${TENANT_ONE}/logo-[0-9a-f-]+\\.png$`));
    assert.ok((await auditRows(TENANT_ONE, "settings.updated", TENANT_ONE)).length > 0);
    // Clean up: remove the logo again (also exercises the old-object cleanup path).
    assert.deepEqual(await settings.updateBrandingAction(brandingForm({ removeLogo: "on" })), { ok: true });
  });

  it("onboarding → location quota (Starter) and sandbox plan switch; non-sandbox cannot switch", async () => {
    for (const channelMode of ["sandbox", "skip"] as const) {
      const suffix = `${channelMode}-${Date.now()}`;
      const email = `merchant-${suffix}@example.test`;
      const password = `Merchant-${suffix}`;
      await createAuthUser(email, password);
      requestState.jar = await signInJar(email, password);

      const url = await expectRedirect(
        onboarding.completeOnboardingAction({
          idempotencyKey: crypto.randomUUID(),
          businessName: `Merchant ${suffix}`,
          legalName: "",
          countryCode: "DE",
          baseCurrency: "EUR",
          timezone: "Europe/Berlin",
          weightUnit: "kg",
          dimensionUnit: "cm",
          taxRegime: "EU_VAT",
          taxProfileName: "",
          taxId: "DE123456789",
          pricesIncludeTax: true,
          locationType: "warehouse",
          locationCode: "BER-01",
          locationName: "Berlin",
          locationCity: "Berlin",
          locationPostalCode: "10115",
          channelMode,
        })
      );
      assert.equal(url, "/dashboard");
      assert.deepEqual(
        (await getServerSessionContext()).mfa,
        { state: "ok", enrolled: false, roleRequired: true },
        "email OTP already satisfied the second step; an authenticator stays optional"
      );
      await connectAuthenticator(requestState.jar, email);
      const session = await getServerSessionContext();
      assert.equal(session.role, "tenant_admin");
      assert.ok((await auditRows(session.tenantId!, "tenant.onboarded")).length === 1);

      if (channelMode === "sandbox") {
        // Starter allows 2 locations: onboarding created 1.
        assert.deepEqual(await settings.addLocationAction({ code: "BER-02", name: "Berlin 2", type: "store" }), { ok: true });
        const third = await settings.addLocationAction({ code: "BER-03", name: "Berlin 3", type: "warehouse" });
        assert.equal(third.ok ? "ok" : third.error, "quota_exceeded");
        assert.ok((await auditRows(session.tenantId!, "location.created")).length === 1);

        assert.deepEqual(await billing.changePlanAction({ planCode: "growth" }), { ok: true });
        const rows = await withVerifiedTenant(session.accessToken!, session.tenantId!, (tx) =>
          tx.execute<{ status: string; billing_provider: string }>(sql`
            select s.status, s.billing_provider from public.subscriptions s
            join public.plans p on p.id = s.plan_id where p.code = 'growth'`)
        );
        assert.deepEqual(rows[0], { status: "active", billing_provider: "sandbox" });
        assert.ok((await auditRows(session.tenantId!, "billing.plan_changed")).length === 1);
        const internal = await billing.changePlanAction({ planCode: "founder_internal" });
        assert.equal(internal.ok, false);
        // Phase 6.5: self-service downgrades are blocked (OM019); the picker gets the same answer.
        const downgrade = await billing.changePlanAction({ planCode: "starter" });
        assert.equal(downgrade.ok ? "ok" : downgrade.error, "plan_downgrade_blocked");
        const overview = await tenantQueries.getBillingOverview();
        const byCode = Object.fromEntries(overview.plans.map((p) => [p.code, p.switchBlockedReason]));
        assert.deepEqual(
          { starter: byCode.starter, growth: byCode.growth, scale: byCode.scale },
          { starter: "downgrade_blocked", growth: "current", scale: null }
        );
      } else {
        const blocked = await billing.changePlanAction({ planCode: "scale" });
        assert.equal(blocked.ok ? "ok" : blocked.error, "billing_not_configured");
      }
    }
  });
});
