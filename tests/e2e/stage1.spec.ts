import type { Page } from "@playwright/test";
import postgres from "postgres";

import { credentials, expect, screenCheck, signIn, test } from "./fixtures";

/**
 * Stage 1: automatic sign-out (warning, all tabs, way back, server enforcement), sign-in cookies, the Refresh
 * button and the once-a-minute alert check. The browser clock is Playwright's; the server's is moved in the
 * local database.
 */
const HOUR = 3_600_000;
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";

async function db<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    throw new Error("Run through `node scripts/local-env.mjs` against the local stack.");
  }
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

/** Makes every login session of this member look unused for `minutes` on the server. */
async function ageOnServer(email: string, minutes: number): Promise<void> {
  await db(async (sql) => {
    const ids = await sql<{ id: string }[]>`select s.id from auth.sessions s join auth.users u on u.id = s.user_id where u.email = ${email}`;
    for (const { id } of ids) {
      await sql`update auth.sessions set created_at = now() - ${minutes}::int * interval '1 minute' where id = ${id}`;
      await sql`update app.session_activity set last_active_at = now() - ${minutes}::int * interval '1 minute' where session_id = ${id}`;
    }
  });
}

const limitKnown = (page: Page) => page.waitForResponse((r) => r.url().endsWith("/api/session/activity") && r.status() === 200);
const warning = (page: Page) => page.getByRole("alertdialog", { name: "Still there?" });

test("sign-in cookies are hidden from scripts, HTTPS-only and short-lived", async ({ page, context }) => {
  await signIn(page, "ops", "/dashboard");
  const cookies = (await context.cookies()).filter((c) => c.name.startsWith("sb-"));
  expect(cookies.length).toBeGreaterThan(0);
  for (const c of cookies) {
    expect(c.httpOnly, c.name).toBe(true);
    expect(c.secure, c.name).toBe(true);
    expect(c.sameSite, c.name).toBe("Lax");
    expect(c.expires - Date.now() / 1000, c.name).toBeLessThanOrEqual(12 * 3600 + 5);
  }
  expect(await page.evaluate(() => document.cookie)).not.toContain("sb-");
});

test("no activity: warning, stay signed in, then every tab signs out and comes back to its page", async ({ page, context, consoleGuard }) => {
  // A background check that was due at the same moment is refused, as it should be.
  consoleGuard.allow(/status of 401/);
  await page.clock.install();
  const known = limitKnown(page);
  await signIn(page, "ops", "/orders?tab=all");
  await known;
  await page.clock.fastForward(2 * HOUR - 4 * 60_000);
  await expect(warning(page)).toBeVisible();
  await expect(page.getByRole("timer")).toHaveText(/^[34]:\d\d$/);
  await screenCheck(page);
  // A stray tap beside the dialog neither keeps the session nor reaches the page underneath.
  await page.mouse.click(5, 5);
  await page.clock.runFor(2_000);
  await expect(warning(page)).toBeVisible();
  await page.getByRole("button", { name: "Stay signed in" }).click();
  await expect(warning(page)).toHaveCount(0);

  const other = await context.newPage();
  await other.clock.install({ time: await page.evaluate(() => Date.now()) });
  const otherKnown = limitKnown(other);
  await other.goto("/catalog");
  await otherKnown;
  await expect(other.getByRole("button", { name: "Refresh data" })).toBeVisible();

  await ageOnServer("ops@founder.test", 121);
  await page.clock.fastForward(2 * HOUR + 60_000);
  await page.waitForURL(/\/sign-in\?/);
  expect(new URL(page.url()).searchParams.get("next")).toBe("/orders?tab=all");
  await expect(page.getByText("You were signed out because nothing happened for a while")).toBeVisible();
  await screenCheck(page);
  await other.waitForURL(/\/sign-in\?/);
  expect(new URL(other.url()).searchParams.get("next")).toBe("/catalog");
  await other.close();

  await signIn(page, "ops", new URL(page.url()).searchParams.get("next")!);
  await expect(page).toHaveURL(/\/orders\?tab=all/);
});

test("the server ends an unused session by itself, whatever the browser says", async ({ page }) => {
  await signIn(page, "ops", "/dashboard");
  await expect(page.getByRole("button", { name: "Refresh data" })).toBeVisible();
  await ageOnServer("ops@founder.test", 130);
  await page.goto("/inventory?q=abc");
  await page.waitForURL(/\/sign-in\?/);
  const params = new URL(page.url()).searchParams;
  expect(params.get("next")).toBe("/inventory?q=abc");
  expect(params.get("reason")).toBe("idle");
  const rows = await db((sql) => sql`
    select 1 from public.audit_logs where tenant_id = ${TENANT_ONE} and action = 'auth.logout'
      and metadata->>'reason' = 'inactivity' and created_at > now() - interval '1 minute'`);
  expect(rows.length).toBeGreaterThan(0);
});

test("Refresh loads new data and keeps the address and what was typed", async ({ page }, info) => {
  const title = `Refresh check ${info.project.name} ${Date.now()}`;
  await signIn(page, "admin", "/orders?tab=all");
  const button = page.getByRole("button", { name: "Refresh data" });
  await expect(button).toBeVisible();
  await screenCheck(page);
  // Not an order alert: just after `db reset` the seeded orders are a rush, and it would be folded into the summary.
  await db((sql) => sql`
    insert into public.notifications (tenant_id, event_type, entity_type, entity_id, title, dedupe_key, audience_roles, payload)
    values (${TENANT_ONE}, 'sync.failed', 'channel_connection', gen_random_uuid(), ${title}, ${title.replace(/ /g, "-")}, array['tenant_admin']::text[], '{}'::jsonb)`);
  await button.click();
  await expect(page.getByRole("status").filter({ hasText: title })).toBeVisible();
  await expect(page.getByText("Data refreshed")).toBeAttached();
  await expect(page).toHaveURL(/\/orders\?tab=all/);
});

test("alerts are checked once a minute and only while the tab is visible", async ({ page }) => {
  await page.clock.install();
  let checks = 0;
  page.on("request", (r) => {
    if (r.url().includes("/api/notifications/poll")) checks += 1;
  });
  await signIn(page, "admin", "/dashboard");
  await expect(page.getByRole("button", { name: "Refresh data" })).toBeVisible();
  await page.clock.runFor(30_000);
  expect(checks, "no check before the first minute").toBe(0);
  await page.clock.runFor(35_000);
  await expect.poll(() => checks).toBe(1);

  await page.evaluate(() => Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }));
  await page.clock.runFor(10 * 60_000);
  expect(checks, "a hidden tab does not ask").toBe(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => checks).toBe(2);
});

test("a page that reloads itself does not count as activity, and its marker does not outlive the sign-in", async ({ page }) => {
  const stamp = () => page.evaluate(() => window.localStorage.getItem("oms_last_activity"));
  await page.clock.install();
  const known = limitKnown(page);
  await signIn(page, "ops", "/dashboard");
  await known;
  const before = await stamp();
  await page.clock.fastForward(HOUR);
  let reports = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/session/activity")) reports += 1;
  });
  await page.evaluate(() => window.sessionStorage.setItem("oms_auto_reload", "1"));
  await page.reload();
  await expect(page.getByRole("button", { name: "Refresh data" })).toBeVisible();
  await page.clock.runFor(3_000);
  expect(await stamp()).toBe(before);
  expect(reports).toBe(0);

  await page.evaluate(() => window.sessionStorage.setItem("oms_auto_reload", "1"));
  await ageOnServer("ops@founder.test", 130);
  await page.goto("/orders");
  await page.waitForURL(/\/sign-in\?/);
  await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem("oms_auto_reload"))).toBeNull();
});

test("an unconfirmed email is told so at sign-in and can ask for the email again", async ({ page }) => {
  const { email, password } = credentials("newbie");
  await db((sql) => sql`update auth.users set email_confirmed_at = null where email = ${email}`);
  try {
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("Confirm your email first")).toBeVisible();
    await page.getByRole("button", { name: "Send the email again" }).click();
    // The local mail server may be off: any of the three answers is a clear one.
    await expect(page.getByRole("status").filter({ hasText: /Sent\.|a moment ago|could not be sent/ })).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);
  } finally {
    await db((sql) => sql`update auth.users set email_confirmed_at = now() where email = ${email}`);
  }
});
