import type { Page } from "@playwright/test";
import postgres from "postgres";

import { credentials, currentCaptureAt, expect, finishEmailChallenge, resetLocalEmailOtpState, screenCheck, signIn, test, waitForNetworkQuiet } from "./fixtures";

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
  // A background check still on its way would end the session first, and leave the next page nothing to explain.
  await waitForNetworkQuiet(page);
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

test("Refresh and the inactivity warning keep a half-filled form, its focus and the drawer around it", async ({ page }) => {
  await page.clock.install();
  const known = limitKnown(page);
  await signIn(page, "admin", "/settings");
  await known;
  const phone = page.locator("#bp-support-phone");
  await phone.fill("+91 98765 00000");
  await page.getByRole("button", { name: "Refresh data" }).click();
  await expect(page.getByText("Data refreshed")).toBeAttached();
  await expect(phone).toHaveValue("+91 98765 00000");

  await page.goto("/catalog");
  await page.getByRole("button", { name: "Add product" }).click();
  const name = page.getByLabel("Product name");
  await name.fill("Half typed");
  await page.clock.fastForward(2 * HOUR - 4 * 60_000);
  await expect(warning(page)).toBeVisible();
  // Page shortcuts must not work behind the warning.
  await page.keyboard.press("Control+k");
  await expect(page.getByPlaceholder("Search or jump to…")).toHaveCount(0);
  // The second click of a double click must not reach the drawer's overlay.
  await page.getByRole("button", { name: "Stay signed in" }).dblclick();
  await expect(warning(page)).toHaveCount(0);
  await expect(name).toHaveValue("Half typed");
  await expect(name).toBeFocused();

  // Enter kept down on the button must not go on to submit the form underneath.
  await page.clock.fastForward(2 * HOUR - 4 * 60_000);
  await expect(warning(page)).toBeVisible();
  await page.getByRole("button", { name: "Stay signed in" }).focus();
  await page.keyboard.down("Enter");
  await expect(warning(page)).toHaveCount(0);
  await expect(name).toBeFocused();
  await page.clock.runFor(1_000);
  await page.evaluate(() => {
    const w = window as unknown as { enters: number };
    w.enters = 0;
    window.addEventListener("keydown", (e) => { if (e.key === "Enter") w.enters++; });
  });
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await page.evaluate(() => (window as unknown as { enters: number }).enters)).toBe(0);
  await expect(name).toHaveValue("Half typed");
  // Released and pressed again, a key works as usual.
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await expect(name).toHaveValue("Half typed!");
});

test("a colleague's change is never overwritten after Refresh: the typed text stays and the save is refused", async ({ page }) => {
  await signIn(page, "admin", "/settings");
  const footer = page.locator("#bp-invoice-footer");
  await expect(footer).toBeVisible();
  await footer.fill("Typed here");
  const [{ legal_name: legal }] = await db((sql) => sql<{ legal_name: string | null }[]>`select legal_name from public.tenants where id = ${TENANT_ONE}`);
  try {
    await db((sql) => sql`update public.tenants set legal_name = 'Changed by a colleague', updated_at = now() where id = ${TENANT_ONE}`);
    await page.getByRole("button", { name: "Refresh data" }).click();
    await expect(page.getByText("Someone else saved a change here")).toBeVisible();
    await expect(footer).toHaveValue("Typed here");
    const form = page.locator("form").filter({ has: footer });
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByRole("alert")).toBeVisible();
    const [row] = await db((sql) => sql<{ legal_name: string }[]>`select legal_name from public.tenants where id = ${TENANT_ONE}`);
    expect(row!.legal_name).toBe("Changed by a colleague");
  } finally {
    await db((sql) => sql`update public.tenants set legal_name = ${legal}, updated_at = now() where id = ${TENANT_ONE}`);
  }
});

test("F8 cannot pay at the till behind the warning", async ({ page }) => {
  await page.clock.install();
  const known = limitKnown(page);
  await signIn(page, "admin", "/pos");
  await known;
  await page.evaluate(() => {
    const w = window as unknown as { shortcuts: string[] };
    w.shortcuts = [];
    window.addEventListener("keydown", (e) => w.shortcuts.push(e.key));
  });
  await page.keyboard.press("F8");
  await page.clock.fastForward(2 * HOUR - 4 * 60_000);
  await expect(warning(page)).toBeVisible();
  await page.keyboard.press("F8");
  await page.keyboard.press("F2");
  expect(await page.evaluate(() => (window as unknown as { shortcuts: string[] }).shortcuts), "only the one from before the warning").toEqual(["F8"]);
  await page.keyboard.press("Escape");
  await expect(warning(page)).toHaveCount(0);
});

test("the way back after signing in never leaves this site", async ({ page, baseURL }) => {
  const { email, password } = credentials("ops");
  await page.goto(`/sign-in?next=${encodeURIComponent("//evil.example")}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  // What the form carries is checked again on the server, so a tampered field gets nowhere either.
  await page.evaluate(() => {
    const form = document.querySelector("form")!;
    form.querySelector('input[name="next"]')?.remove();
    form.insertAdjacentHTML("beforeend", '<input type="hidden" name="next" value="/\\evil.example">');
  });
  await resetLocalEmailOtpState(email);
  const challengeSince = (await currentCaptureAt()) + 1;
  await page.getByRole("button", { name: "Sign in" }).click();
  await finishEmailChallenge(page, email, challengeSince);
  await page.waitForURL(/\/dashboard/);
  // Signed in already: the page itself redirects.
  for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "/%09/evil.example", "/\t/evil.example", "//evil.example/%2f..", "javascript:alert(1)", "https:evil.example", "@evil.example", "/x\r\nLocation: https://evil.example"]) {
    await page.goto(`/sign-in?next=${encodeURIComponent(bad)}`);
    await page.waitForURL(/\/dashboard/);
    expect(new URL(page.url()).origin, bad).toBe(new URL(baseURL!).origin);
  }
  await page.goto(`/sign-in?next=${encodeURIComponent("/orders?tab=all")}`);
  await expect(page).toHaveURL(/\/orders\?tab=all/);
});

test("without a workspace every dashboard page leads to the plain Create workspace page", async ({ page, consoleGuard }) => {
  await signIn(page, "newbie");
  await expect(page).toHaveURL(/\/onboarding/);
  await expect(page.getByRole("button", { name: "Create workspace" })).toBeVisible();
  await expect(page.getByLabel("Business name")).toHaveCount(0);
  await screenCheck(page);
  for (const path of ["/dashboard", "/orders", "/settings", "/pos"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/onboarding/);
  }
  // From the page, so that it carries the sign-in cookies.
  consoleGuard.allow(/status of 401/);
  const poll = await page.evaluate(async () => {
    const res = await fetch("/api/notifications/poll?after=0");
    return { status: res.status, body: (await res.json()) as unknown };
  });
  expect(poll).toEqual({ status: 401, body: { error: "session_invalid" } });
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
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect(checks, "a hidden tab does not ask, not even when the connection returns").toBe(1);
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
