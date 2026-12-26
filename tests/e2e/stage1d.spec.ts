import { randomInt, randomUUID } from "node:crypto";

import { createClient } from "@supabase/supabase-js";
import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, setUpTwoStep, signIn, test, type UserKey } from "./fixtures";

/**
 * Stage 1D: the Security Events pages (workspace and /admin), the links of security alerts, and the sign-in limit as a person
 * sees it. The owner and the attacked address are made for each run, so no shared login is locked out or changed.
 */
type Person = { id: string; email: string; password: string; tenantId: string };
const PATH = "/settings/security-events";

function local(name: "MIGRATION_DATABASE_URL" | "SUPABASE_URL"): string {
  const url = process.env[name];
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("Run through `node scripts/local-env.mjs` against the local stack.");
  return url;
}

async function db<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(local("MIGRATION_DATABASE_URL"), { max: 1, prepare: false, onnotice: () => {} });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

/** A login of its own; without `tenantId` also a workspace of its own. */
async function person(role: "tenant_admin" | "viewer", tenantId?: string): Promise<Person> {
  const id = randomUUID().slice(0, 8);
  const p = { email: `s1d-${id}@example.test`, password: `Start-pass-${id}` };
  const admin = createClient(local("SUPABASE_URL"), process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await admin.auth.admin.createUser({ ...p, email_confirm: true, user_metadata: { full_name: "Test Person" } });
  if (error) throw error;
  const tenant = tenantId ?? randomUUID();
  await db(async (sql) => {
    if (!tenantId) await sql`insert into public.tenants (id, slug, name, country_code) values (${tenant}, ${`s1d-${id}`}, ${`S1D ${id}`}, 'IN')`;
    await sql`insert into public.tenant_memberships (tenant_id, user_id, role)
      select ${tenant}, id, ${role}::public.tenant_membership_role from public.users where email = ${p.email}`;
  });
  return { ...p, id, tenantId: tenant };
}

async function submitSignIn(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

const table = (page: Page) => page.getByRole("region", { name: "Events" }).getByRole("table");
const eventButton = (page: Page, name: string | RegExp) => table(page).getByRole("button", { name });
const filter = async (page: Page, choices: { category?: string; status?: string }) => {
  if (choices.category) await page.getByLabel("Category").selectOption({ label: choices.category });
  if (choices.status) await page.getByLabel("Status", { exact: true }).selectOption({ label: choices.status });
  await page.getByRole("button", { name: "Apply filters" }).click();
};

test("owner: summary, filters, an opened document, and the alert that leads here", async ({ page, consoleGuard }) => {
  test.setTimeout(180_000);
  const owner = await person("tenant_admin");
  const member = await person("viewer", owner.tenantId);
  const orderId = await db(async (sql) => {
    const [order] = await sql<{ id: string }[]>`
      insert into public.orders (tenant_id, channel, currency, external_order_id, subtotal, grand_total)
      values (${owner.tenantId}, 'shopify', 'INR', ${`S1D-${owner.id}`}, 0, 0) returning id`;
    return order!.id;
  });

  await page.goto(`/sign-in?next=${encodeURIComponent(PATH)}`);
  await submitSignIn(page, owner.email, owner.password);
  await setUpTwoStep(page, owner.password);
  await expect(page).toHaveURL(new RegExp(`${PATH}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Security events" })).toBeVisible();
  const cards = page.locator("section", { has: page.getByRole("heading", { name: "Summary" }) }).locator("dl > div");
  await expect(cards).toHaveCount(7);
  for (const label of ["Failed sign-ins, 24 hours", "Failed sign-ins, 7 days", "Blocked sign-ins, 24 hours", "Blocked sign-ins, 7 days", "Role changes, 7 days", "Key changes, 7 days", "Support sessions, 7 days"]) {
    await expect(cards.filter({ hasText: label }).locator("dd")).toHaveText("0");
  }
  await expect(eventButton(page, /^Two-step login turned on/)).toBeVisible();
  await screenCheck(page);

  // A real document, opened with the owner's own cookies.
  const pdf = await page.request.get(`/orders/${orderId}/documents/picklist`);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
  await filter(page, { category: "Documents", status: "Done" });
  await expect(page).toHaveURL(new RegExp(`${PATH}\\?category=documents&status=success$`));
  await expect(eventButton(page, /^Document opened/)).toHaveCount(1);
  await expect(eventButton(page, /^Two-step login turned on/)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Events" }), "the keyboard goes on at the results").toBeFocused();
  await screenCheck(page);

  await eventButton(page, /^Document opened/).click();
  const drawer = page.getByRole("dialog", { name: "Document opened" });
  await expect(drawer.getByText("Pick list", { exact: true })).toBeVisible();
  await expect(drawer.getByText(owner.email)).toBeVisible();
  await expect(drawer.getByText("document.opened")).toBeVisible();
  await screenCheck(page);
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(eventButton(page, /^Document opened/)).toBeFocused();

  // The filters live in the address: they survive a reload, and Back returns to them.
  await page.reload();
  await expect(page.getByLabel("Category")).toHaveValue("documents");
  await filter(page, { status: "Blocked" });
  await expect(page.getByText("No events match these filters")).toBeVisible();
  await screenCheck(page);
  await page.goBack();
  await expect(page.getByLabel("Status", { exact: true })).toHaveValue("success");
  await expect(eventButton(page, /^Document opened/)).toBeVisible();
  await page.getByLabel("From (UTC)").fill("2026-02-02");
  await page.getByLabel("To (UTC)").fill("2026-02-01");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByRole("alert").filter({ hasText: `"To" can't be before "From".` })).toBeVisible();
  await expect(page).toHaveURL(/status=success$/);
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(new RegExp(`${PATH}$`));
  await expect(page.getByLabel("From (UTC)")).toHaveValue("");

  // A role change raises an alert; the alert opens the team events.
  await page.goto("/settings/team");
  await page.getByLabel(`Change role: ${member.email}`).selectOption("sales_rep");
  await expect
    .poll(() => db(async (sql) => (await sql<{ deep_link: string }[]>`select deep_link from public.notifications where tenant_id = ${owner.tenantId} and event_type = 'security.alert'`).map((n) => n.deep_link)))
    .toEqual([`${PATH}?category=team`]);
  await page.goto("/settings/notifications");
  await page.getByRole("link", { name: /A team member's role was changed/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`${PATH}\\?category=team$`));
  await expect(page.getByLabel("Category")).toHaveValue("team");
  await eventButton(page, /^Team member's role changed/).click();
  const change = page.getByRole("dialog", { name: "Team member's role changed" });
  await expect(change.getByText("Viewer", { exact: true })).toBeVisible();
  await expect(change.getByText("Sales Rep", { exact: true })).toBeVisible();
  await expect(change.getByText(member.email), "whose role it was").toBeVisible();
  await expect(change.getByText(owner.email), "who changed it").toBeVisible();
  await screenCheck(page);
  await page.keyboard.press("Escape");
  await expect(cards.filter({ hasText: "Role changes, 7 days" }).locator("dd")).toHaveText("1");

  // Owning a workspace is not running the platform.
  consoleGuard.allow(/status of 403/);
  expect((await page.goto("/admin/security-events"))!.status()).toBe(403);
  await expect(page.getByRole("heading", { name: "Security events" })).toHaveCount(0);
  expect(await page.content()).not.toContain("b0000000-0000-4000-8000-000000000001");
});

test("other roles: 403 and no link", async ({ page, consoleGuard }) => {
  test.setTimeout(180_000);
  consoleGuard.allow(/status of 403/);
  for (const key of ["ops", "sales", "warehouse", "viewer"] satisfies UserKey[]) {
    await page.goto("about:blank");
    await page.context().clearCookies();
    await signIn(page, key, "/settings/security");
    await expect(page.getByRole("heading", { name: "Change password" }).or(page.getByLabel("Current password")).first(), key).toBeVisible();
    await expect(page.locator(`a[href="${PATH}"]`), key).toHaveCount(0);
    const res = await page.goto(PATH);
    expect(res!.status(), key).toBe(403);
    await expect(page.getByRole("heading", { name: "Security events" }), key).toHaveCount(0);
  }
  await screenCheck(page);
});

test("too many sign-ins: the wait is shown, and the platform sees the attempts that belong to nobody", async ({ page, browser, baseURL }) => {
  test.setTimeout(180_000);
  // Its own address, so the shared limit for this computer is not used up for the other tests.
  const ip = `198.51.100.${randomInt(1, 255)}`;
  const email = `nobody-${randomUUID()}@example.test`;
  const attacker = await (await browser.newContext({ baseURL, viewport: page.viewportSize(), extraHTTPHeaders: { "x-forwarded-for": ip } })).newPage();
  const problems: string[] = [];
  attacker.on("console", (m) => (m.type() === "error" ? problems.push(m.text()) : undefined));
  attacker.on("pageerror", (e) => problems.push(e.message));
  await attacker.goto("/sign-in");
  const wait = attacker.getByText(/^Too many attempts\. Try again in \d+ minutes?\.$/);
  for (let i = 0; i < 11; i++) {
    const answered = attacker.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/sign-in");
    await submitSignIn(attacker, email, `wrong-${i}`);
    await (await answered).finished();
    if (i < 10) await expect(wait, `attempt ${i + 1}`).toHaveCount(0);
  }
  await expect(wait).toBeVisible();
  await expect(attacker.getByLabel("Email")).toHaveValue(email);
  await screenCheck(attacker);
  expect(problems).toEqual([]);
  await attacker.context().close();

  await signIn(page, "admin", "/admin");
  await page.getByRole("navigation").getByRole("link", { name: "Security events" }).click();
  await expect(page).toHaveURL(/\/admin\/security-events$/);
  await expect(page.getByRole("columnheader", { name: "Workspace" })).toBeVisible();
  await screenCheck(page);
  await page.getByLabel("Only events without a workspace").check();
  await filter(page, { category: "Sign-in" });
  await expect(page).toHaveURL(/\?category=sign_in&unassigned=true$/);
  const mine = table(page).getByRole("row").filter({ hasText: ip });
  await expect(mine.filter({ hasText: "Too many sign-in attempts" }).first()).toBeVisible();
  await expect(mine.filter({ hasText: "Sign-in failed" }).first()).toBeVisible();
  // Every row on the page, not only this run's.
  const rows = table(page).getByRole("row");
  await expect(rows.filter({ hasText: "No workspace" })).toHaveCount((await rows.count()) - 1);
  await screenCheck(page);
  await mine.filter({ hasText: "Too many sign-in attempts" }).first().getByRole("button").click();
  const drawer = page.getByRole("dialog", { name: "Too many sign-in attempts" });
  await expect(drawer.getByText("Too many tries for one account")).toBeVisible();
  await expect(drawer).not.toContainText(email);
  await screenCheck(page);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(/\/admin\/security-events$/);
  await page.getByLabel("Workspace ID").fill("not-an-id");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("Enter a full workspace ID.")).toBeVisible();
  await page.getByLabel("Workspace ID").fill("b0000000-0000-4000-8000-000000000001");
  await page.getByLabel("Only events without a workspace").check();
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("Choose one: a workspace ID, or events without a workspace.")).toBeVisible();
  await page.getByLabel("Only events without a workspace").uncheck();
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/tenantId=b0000000-0000-4000-8000-000000000001$/);
  await expect(table(page).getByText("No workspace")).toHaveCount(0);

  // The owner of Tenant #1 finds the page from the command palette as well.
  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Command palette" }).click();
  await page.getByRole("option", { name: "Security events" }).click();
  await expect(page).toHaveURL(new RegExp(`${PATH}$`));
  await screenCheck(page);
});
