#!/usr/bin/env node
/**
 * LOCAL ONLY. Creates Supabase Auth dev users for Tenant #1 (one per role, plus a user with no
 * workspace) so Playwright and integration tests can sign in for real. Passwords are derived
 * from the local stack's JWT secret: deterministic for tests, never valid anywhere else.
 * The admin (owner and platform admin) also gets a verified authenticator with a secret derived the same way, because
 * two-step login is enforced for that role here too: scripts and tests compute real codes (scripts/totp.ts).
 *
 * Usage: node scripts/dev-users.mjs   (idempotent)
 */
import { createHash } from "node:crypto";

import { createClient } from "@supabase/supabase-js";
import postgres from "postgres";

import { localStatus, assertLoopback } from "./local-stack.mjs";
import { base32Encode, totp } from "./totp.ts";
import { captureDevEmailOtp } from "../lib/auth/email-otp-dev-capture.ts";
import { generateEmailOtpCode, hashEmailOtpCode } from "../lib/auth/email-otp-core.ts";

export const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";

export const DEV_USERS = [
  { key: "admin", email: "admin@founder.test", fullName: "Founder Admin", role: "tenant_admin", platformAdmin: true, totp: true },
  { key: "ops", email: "ops@founder.test", fullName: "Ops Manager", role: "operations_manager" },
  { key: "sales", email: "sales@founder.test", fullName: "Sales Rep", role: "sales_rep" },
  { key: "viewer", email: "viewer@founder.test", fullName: "Read Only", role: "viewer" },
  { key: "warehouse", email: "warehouse@founder.test", fullName: "Warehouse Staff", role: "warehouse_staff" },
  { key: "newbie", email: "newbie@example.test", fullName: "New Merchant", role: null },
];

export function devPassword(status, key) {
  return `Dev-${createHash("sha256").update(`dev-user:${key}:${status.JWT_SECRET}`).digest("hex").slice(0, 20)}`;
}

export function devTotpSecret(status, key) {
  return base32Encode(createHash("sha256").update(`dev-totp:${key}:${status.JWT_SECRET}`).digest().subarray(0, 20));
}

/** email -> base32 secret of every authenticator the scripts and tests connected. */
export const totpSecrets = new Map();

let cachedLoginPoolUrl;
async function loginPoolUrl() {
  if (process.env.DATABASE_URL?.includes("@")) return process.env.DATABASE_URL;
  if (cachedLoginPoolUrl) return cachedLoginPoolUrl;
  const { prepareLocalEnv } = await import("./local-env.mjs");
  cachedLoginPoolUrl = (await prepareLocalEnv()).DATABASE_URL;
  return cachedLoginPoolUrl;
}

async function passEmailSecondStep(status, client, email) {
  const { data } = await client.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error(`no session for ${email}`);
  const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  const sessionId = payload.session_id;
  const admin = postgres(status.DB_URL, { max: 1, prepare: false, onnotice: () => {} });
  const loginUrl = await loginPoolUrl();
  const login = postgres(loginUrl, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const [row] = await admin`select pu.id from public.users pu join auth.users au on au.id = pu.auth_user_id where au.email = ${email}`;
    if (!row) throw new Error(`public.users missing for ${email}`);
    const code = generateEmailOtpCode();
    await captureDevEmailOtp(row.id, sessionId, code);
    const hash = hashEmailOtpCode(row.id, sessionId, code);
    const issue = () => login`select app.email_otp_issue(${token}, ${hash})`;
    try {
      await issue();
    } catch (err) {
      if (err.code === "22023" && String(err.message).includes("second step already done")) return;
      if (err.code === "OM0A0" || err.code === "OM0A3") {
        await admin`delete from public.user_email_otp_challenges where user_id = ${row.id}::uuid`;
        await issue();
      } else throw err;
    }
    const [{ result }] = await login`select app.email_otp_verify(${token}, ${hash}) as result`;
    if (result === "ok") return;
    if (result !== "invalid") throw new Error(`email second step ${email}: ${result}`);
    await issue();
    const [{ result: retry }] = await login`select app.email_otp_verify(${token}, ${hash}) as result`;
    if (retry !== "ok") throw new Error(`email second step ${email}: ${retry}`);
  } finally {
    await admin.end();
    await login.end();
  }
}

/** Second step after password sign-in: TOTP when seeded, otherwise the dev email code path. */
export async function passSecondStep(client, email, { preferTotp = true } = {}) {
  const secret = totpSecrets.get(email);
  if (preferTotp && secret) {
    const { data, error } = await client.auth.mfa.listFactors();
    if (error) throw new Error(`listFactors ${email}: ${error.message}`);
    const factor = data.totp[0];
    if (factor) {
      const verified = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code: totp(secret) });
      if (verified.error) throw new Error(`second step ${email}: ${verified.error.message}`);
      return;
    }
  }
  const status = localStatus();
  await passEmailSecondStep(status, client, email);
}

/** Replaces the user's authenticators with the deterministic one. The id is derived too, so running this again changes nothing. */
async function seedAuthenticator(sql, status, key, email, authUserId) {
  const secret = devTotpSecret(status, key);
  const id = createHash("sha256").update(`dev-factor:${authUserId}`).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
  await sql`delete from auth.mfa_factors where user_id = ${authUserId} and id <> ${id}`;
  await sql`
    insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, secret, created_at, updated_at)
    values (${id}, ${authUserId}, 'Local dev authenticator', 'totp', 'verified', ${secret}, now(), now())
    on conflict (id) do update set secret = excluded.secret, status = 'verified'`;
  totpSecrets.set(email, secret);
}

export async function seedDevUsers() {
  const status = localStatus();
  assertLoopback("API_URL", status.API_URL);
  assertLoopback("DB_URL", status.DB_URL);

  const admin = createClient(status.API_URL, status.SECRET_KEY ?? status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const sql = postgres(status.DB_URL, { max: 1, prepare: false, onnotice: () => {} });
  try {
    for (const u of DEV_USERS) {
      const password = devPassword(status, u.key);
      const existing = await sql`select id from auth.users where email = ${u.email}`;
      if (existing.length === 0) {
        const { error } = await admin.auth.admin.createUser({
          email: u.email,
          password,
          email_confirm: true,
          user_metadata: { full_name: u.fullName },
        });
        if (error) throw new Error(`createUser ${u.email}: ${error.message}`);
      } else {
        const { error } = await admin.auth.admin.updateUserById(existing[0].id, { password });
        if (error) throw new Error(`updateUser ${u.email}: ${error.message}`);
      }
      const [row] = await sql`
        select pu.id, pu.auth_user_id from public.users pu join auth.users au on au.id = pu.auth_user_id
        where au.email = ${u.email}`;
      if (!row) throw new Error(`public.users row missing for ${u.email} (sync trigger)`);
      if (u.role) {
        await sql`
          insert into public.tenant_memberships (tenant_id, user_id, role)
          values (${TENANT_ONE}, ${row.id}, ${u.role}::public.tenant_membership_role)
          on conflict (tenant_id, user_id) do update set role = excluded.role`;
      }
      if (u.platformAdmin) {
        await sql`insert into public.platform_admins (user_id) values (${row.id}) on conflict do nothing`;
      }
      if (u.totp) await seedAuthenticator(sql, status, u.key, u.email, row.auth_user_id);
    }
  } finally {
    await sql.end();
  }
  await seedBillingHistory(status);
  return DEV_USERS.map((u) => ({ ...u, password: devPassword(status, u.key), totpSecret: totpSecrets.get(u.email) ?? null }));
}

/**
 * Historical billing event for Tenant #1 (internal plan, so the UI cannot produce one), written
 * through the real session path: Supabase sign-in -> app_login -> Postgres-verified token ->
 * app_runtime. The audit stamp trigger forbids forging actors, even for postgres.
 */
async function seedBillingHistory(status) {
  const { prepareLocalEnv } = await import("./local-env.mjs");
  const env = await prepareLocalEnv();
  const auth = createClient(status.API_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await auth.auth.signInWithPassword({
    email: DEV_USERS[0].email,
    password: devPassword(status, DEV_USERS[0].key),
  });
  if (error || !data.session) throw new Error(`seed sign-in failed: ${error?.message}`);
  await passSecondStep(auth, DEV_USERS[0].email);
  const { data: current } = await auth.auth.getSession();
  const app = postgres(env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await app.begin(async (tx) => {
      await tx`select app.set_request_context_jwt(${current.session.access_token}, ${TENANT_ONE}::uuid)`;
      await tx`set local role app_runtime`;
      const existing = await tx`select 1 from public.audit_logs where action = 'billing.plan_changed' limit 1`;
      if (existing.length > 0) return;
      await tx`
        insert into public.audit_logs
          (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, summary, status,
           old_values, new_values, metadata)
        values (app.current_tenant_id(), app.current_app_user_id(), 'user', 'billing.plan_changed',
                'subscription', ${TENANT_ONE}, 'Plan changed from growth to founder_internal (dev seed)',
                'success', '{"plan":"growth"}'::jsonb, '{"plan":"founder_internal"}'::jsonb,
                '{"source":"dev-seed"}'::jsonb)`;
    });
  } finally {
    await app.end();
    await auth.auth.signOut();
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/dev-users.mjs")) {
  const users = await seedDevUsers();
  for (const u of users) console.log(`${u.role ?? "(no workspace)"}\t${u.email}`);
  console.log("Passwords: derived per local stack — see devPassword() in scripts/dev-users.mjs.");
  console.log("Two-step code of the admin: npm run dev:code");
}
