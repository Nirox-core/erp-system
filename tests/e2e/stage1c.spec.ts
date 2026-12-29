import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { createClient } from "@supabase/supabase-js";
import { request, type Page } from "@playwright/test";
import postgres from "postgres";

import { totp } from "../../scripts/totp";
import {
  authenticatorCode,
  connectApp,
  credentials,
  currentCaptureAt,
  expect,
  readFreshEmailCode,
  resetLocalEmailOtpState,
  screenCheck,
  shownCodes,
  signIn,
  startSetup,
  test,
} from "./fixtures";

/**
 * Stage 1C: forgotten and changed passwords, two-step login and recovery codes, with real emails (local mailbox) and real
 * authenticator codes. Every test makes its own people in their own workspace, so nothing here changes the shared logins.
 */
type Role = "tenant_admin" | "sales_rep" | "warehouse_staff";
type Person = { email: string; password: string };
const codeFor = (secret: string) => totp(secret);
const wrongCodeFor = (secret: string) => String((Number(codeFor(secret)) + 500_000) % 1_000_000).padStart(6, "0");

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

async function person(role: Role): Promise<Person> {
  const id = randomUUID().slice(0, 8);
  const p = { email: `e2e-${id}@example.test`, password: `Start-pass-${id}` };
  const admin = createClient(local("SUPABASE_URL"), process.env.SUPABASE_SECRET_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await admin.auth.admin.createUser({ ...p, email_confirm: true, user_metadata: { full_name: "Test Person" } });
  if (error) throw error;
  await db(async (sql) => {
    const tenant = randomUUID();
    await sql`insert into public.tenants (id, slug, name, country_code) values (${tenant}, ${`e2e-${id}`}, ${`E2E ${id}`}, 'IN')`;
    await sql`insert into public.tenant_memberships (tenant_id, user_id, role)
      select ${tenant}, id, ${role}::public.tenant_membership_role from public.users where email = ${p.email}`;
  });
  return p;
}

async function logIn(page: Page, { email, password }: Person, next?: string, completeSecondStep = true): Promise<void> {
  await resetLocalEmailOtpState(email);
  const since = (await currentCaptureAt()) + 1;
  await page.goto(next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.pathname !== "/sign-in", { timeout: 60_000 });
  if (completeSecondStep && page.url().includes("/mfa-challenge")) {
    await page.locator('input[name="code"]').fill(await readFreshEmailCode(page, email, since));
    await page.getByRole("button", { name: /Verify code/i }).click();
    await page.waitForURL((url) => !url.pathname.includes("/mfa-challenge"), { timeout: 60_000 });
  }
}

async function resetLink(email: string): Promise<string> {
  let id = "";
  await expect
    .poll(async () => {
      const res = await fetch(`http://127.0.0.1:54324/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
      id = ((await res.json()) as { messages: { ID: string }[] }).messages[0]?.ID ?? "";
      return id;
    })
    .not.toBe("");
  const mail = (await (await fetch(`http://127.0.0.1:54324/api/v1/message/${id}`)).json()) as { HTML: string };
  const url = new URL(mail.HTML.match(/href="([^"]+)"/)![1]!.replaceAll("&amp;", "&"));
  expect(url.pathname).toBe("/auth/callback");
  return url.pathname + url.search;
}

const newPassword = (page: Page) => page.getByLabel("New password", { exact: true });
const repeatPassword = (page: Page) => page.getByLabel("Confirm new password");

test("forgot password: the same answer for every address, and a dead link says so", async ({ page }) => {
  await page.goto("/sign-in");
  await page.getByRole("link", { name: "Forgot password?" }).click();
  await expect(page).toHaveURL(/\/forgot-password$/);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText("Enter a valid email address.")).toBeVisible();
  await expect(page.getByLabel("Work email")).toBeFocused();
  for (const email of [`nobody-${randomUUID()}@example.test`, credentials("viewer").email]) {
    await page.getByLabel("Work email").fill(email);
    await page.getByRole("button", { name: "Send reset link" }).click();
    await expect(page.getByText(`If an account exists for ${email}`)).toBeVisible();
    await screenCheck(page);
    await page.getByRole("button", { name: "Use a different email" }).click();
  }
  for (const path of ["/auth/callback", "/auth/callback?token_hash=%3Cscript%3E&type=recovery", "/reset-password", "/reset-password/confirm"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/forgot-password\?error=link_invalid$/);
  }
  await expect(page.getByText("This link doesn't work any more")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send reset link" })).toBeVisible();
  await screenCheck(page);
});

test("reset link: scanners cannot use it up, a person can, once", async ({ page, browser, baseURL }) => {
  const p = await person("warehouse_staff");
  await page.goto("/forgot-password");
  await page.getByLabel("Work email").fill(p.email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText("If an account exists")).toBeVisible();
  const link = await resetLink(p.email);

  const scanner = await request.newContext({ baseURL });
  for (const method of ["HEAD", "GET", "HEAD", "GET"]) {
    const res = await scanner.fetch(link, { method });
    expect(res.status(), method).toBe(200);
    expect(new URL(res.url()).pathname).toBe("/reset-password/confirm");
  }
  expect((await scanner.storageState()).cookies.filter((c) => c.name.startsWith("sb-"))).toEqual([]);
  await scanner.dispose();

  await page.goto(link);
  await expect(page).toHaveURL(/\/reset-password\/confirm$/);
  expect(await page.content()).not.toContain(new URLSearchParams(link.split("?")[1]).get("token_hash")!);
  expect(await page.evaluate(() => document.cookie)).not.toContain("oms_reset_link");
  await screenCheck(page);
  await page.getByRole("button", { name: "Continue to reset password" }).click();
  await expect(page).toHaveURL(/\/reset-password$/);
  await expect(page.getByText(`For ${p.email}.`)).toBeVisible();

  const save = page.getByRole("button", { name: "Save new password" });
  await newPassword(page).fill("short");
  await expect(page.getByRole("listitem").filter({ hasText: "At least 12 characters" })).toContainText("not met yet");
  await save.click();
  await expect(page.getByText("Use at least 12 characters.")).toBeVisible();
  await expect(newPassword(page)).toBeFocused();
  await screenCheck(page);
  await newPassword(page).fill("Brand-new-pass-1");
  await expect(page.getByRole("listitem").filter({ hasText: "not met yet" })).toHaveCount(0);
  await repeatPassword(page).fill("Brand-new-pass-2");
  await save.click();
  await expect(page.getByText("The two passwords don't match.")).toBeVisible();
  await newPassword(page).fill(p.password);
  await repeatPassword(page).fill(p.password);
  await save.click();
  await expect(page.getByText("Choose a password that's different")).toBeVisible();
  await newPassword(page).fill("Brand-new-pass-1");
  await repeatPassword(page).fill("Brand-new-pass-1");
  await save.click();
  await expect(page.getByRole("heading", { name: "Your password was changed" })).toBeVisible();
  await screenCheck(page);
  await page.getByRole("button", { name: "Go to sign in" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);

  const other = await (await browser.newContext({ baseURL })).newPage();
  await other.goto(link);
  await other.getByRole("button", { name: "Continue to reset password" }).click();
  await expect(other).toHaveURL(/\/forgot-password\?error=link_invalid$/);
  await other.context().close();

  await logIn(page, { ...p, password: "Brand-new-pass-1" }, "/dashboard");
  await expect(page).toHaveURL(/\/dashboard$/);
});

test("warehouse staff change their password and other devices are signed out", async ({ page, browser, baseURL }) => {
  const p = await person("warehouse_staff");
  const phone = await (await browser.newContext({ baseURL })).newPage();
  await logIn(phone, p, "/dashboard");
  await logIn(page, p, "/dashboard");
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Account security" }).click();
  await expect(page).toHaveURL(/\/settings\/security$/);
  await screenCheck(page);

  const change = page.getByRole("button", { name: "Change password" });
  await change.click();
  await expect(page.getByText("Enter your current password.")).toBeVisible();
  await page.getByLabel("Current password").fill("not-it");
  await newPassword(page).fill("Fresh-password-9");
  await repeatPassword(page).fill("Fresh-password-9");
  await change.click();
  await expect(page.getByText("That isn't your current password.")).toBeVisible();
  await expect(newPassword(page), "a refusal keeps what was typed").toHaveValue("Fresh-password-9");
  await screenCheck(page);
  await page.getByLabel("Current password").fill(p.password);
  await change.click();
  await expect(page.getByText("Your password was changed.")).toBeVisible();
  await expect(newPassword(page)).toHaveValue("");

  await phone.goto("/dashboard");
  await expect(phone).toHaveURL(/\/sign-in/);
  await phone.context().close();
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/dashboard$/);
});

test("owner: email verification, optional authenticator, recovery codes, lost phone", async ({ page }) => {
  test.setTimeout(150_000);
  const p = await person("tenant_admin");
  await page.goto(`/sign-in?next=${encodeURIComponent("/settings/security")}`);
  await page.getByLabel("Email").fill(p.email);
  await page.getByLabel("Password").fill(p.password);
  await resetLocalEmailOtpState(p.email);
  const challengeSince = (await currentCaptureAt()) + 1;
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/mfa-challenge\?next=%2Fsettings%2Fsecurity/);
  await page.goto("/mfa-challenge?next=https%3A%2F%2Fevil.example");
  await screenCheck(page);
  await page.locator('input[name="code"]').fill(await readFreshEmailCode(page, p.email, challengeSince));
  await page.getByRole("button", { name: /Verify code/i }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto("/settings/security");
  await expect(page).toHaveURL(/\/settings\/security$/);
  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\/dashboard$/);

  await page.goto("/settings/security");
  await page.getByRole("button", { name: "Set up authenticator" }).click();
  await startSetup(page, p.password);
  await page.getByLabel("6-digit code").fill("12");
  await page.getByLabel("6-digit code").press("Enter");
  await expect(page.getByText("Enter the 6 digits from your app.")).toBeVisible();
  await screenCheck(page);
  const { secret, codes } = await connectApp(page);
  // Nothing sticks out of its box, which the page width alone would not show.
  const list = page.getByRole("list", { name: "Recovery codes" });
  expect(await list.evaluate((el) => [...el.children].every((li) => li.scrollWidth <= li.clientWidth))).toBe(true);
  await screenCheck(page);
  const forward = page.getByRole("button", { name: "Done" });
  await expect(forward).toBeDisabled();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download .txt" }).click()]);
  expect(file.suggestedFilename()).toBe("recovery-codes.txt");
  const saved = await readFile(await file.path(), "utf8");
  for (const c of codes) expect(saved).toContain(c);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Copy all" }).click();
  expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r", "").split("\n")).toEqual(codes);
  await page.getByLabel("I have saved these recovery codes").check();
  await forward.click();
  await expect(page.getByText("10 of 10")).toBeVisible();

  await page.goto("/settings/security");
  await expect(page.getByText("Required — Active on every sign-in")).toBeVisible();
  await expect(page.getByRole("button", { name: "Turn off two-step login" })).toBeVisible();
  await expect(page.getByText("10 of 10")).toBeVisible();
  expect(await page.content()).not.toContain(codes[0]!);
  await page.getByRole("button", { name: "New recovery codes" }).click();
  await page.getByLabel("6-digit code").fill(wrongCodeFor(secret));
  await page.getByRole("button", { name: "Make new codes" }).click();
  await expect(page.getByText("That code isn't right.")).toBeVisible();
  await page.getByLabel("6-digit code").fill(codeFor(secret));
  await page.getByRole("button", { name: "Make new codes" }).click();
  const fresh = await shownCodes(page);
  expect(fresh.some((c) => codes.includes(c))).toBe(false);
  await screenCheck(page);
  await page.getByLabel("I have saved these recovery codes").check();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("10 of 10")).toBeVisible();

  // Lost phone.
  await page.goto("about:blank"); // no alert poll without cookies
  await page.context().clearCookies();
  await logIn(page, p, "/orders", false);
  await expect(page).toHaveURL(/\/mfa-challenge\?next=%2Forders$/);
  await page.getByRole("button", { name: "Lost your phone? Use a recovery code" }).click();
  await screenCheck(page);
  for (const bad of ["nonsense", codes[1]!]) {
    await page.getByLabel("Recovery code").fill(bad);
    await page.getByRole("button", { name: "Use this code" }).click();
    await expect(page.getByText("isn't right or was already used")).toBeVisible();
  }
  await page.getByLabel("Recovery code").fill(fresh[0]!.toLowerCase());
  const afterRecovery = (await currentCaptureAt()) + 1;
  await page.getByRole("button", { name: "Use this code" }).click();
  await expect(page).toHaveURL(/\/mfa-challenge\?next=%2Forders$/);
  await page.locator('input[name="code"]').fill(await readFreshEmailCode(page, p.email, afterRecovery));
  await page.getByRole("button", { name: /Verify code/i }).click();
  await expect(page).toHaveURL(/\/orders$/);
});

test("the platform admin signs in with a code and can sign out instead", async ({ page }) => {
  const { email, password } = credentials("admin");
  await page.goto("/sign-in?next=%2Forders%3Ftab%3Dall");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/mfa-challenge\?next=/);
  await expect(page.locator('input[name="code"]')).toHaveAttribute("autocomplete", "one-time-code");
  await screenCheck(page);
  await page.getByRole("button", { name: /authenticator app/i }).click();
  await page.locator('input[name="code"]').fill(String((Number(authenticatorCode("admin")) + 500_000) % 1_000_000).padStart(6, "0"));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("That code isn't right.")).toBeVisible();
  await expect(page.locator('input[name="code"]')).toBeFocused();
  await expect(page.locator('input[name="code"]')).toHaveValue("");
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/mfa-challenge\?next=%2Fadmin$/);
  await page.getByRole("button", { name: /authenticator app/i }).click();
  await page.locator('input[name="code"]').fill(authenticatorCode("admin"));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await page.goto("/mfa-setup?next=%2Forders");
  await expect(page.getByLabel("Current password")).toBeVisible();
  await page.getByRole("link", { name: "Continue" }).click();
  await expect(page).toHaveURL(/\/orders$/);
  await page.goto("/mfa-challenge?next=%2F%2Fevil.example");
  await expect(page).toHaveURL(/\/dashboard$/);

  await page.goto("about:blank"); // no alert poll without cookies
  await page.context().clearCookies();
  await signIn(page, "admin");
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.goto("/mfa-challenge");
  await expect(page).toHaveURL(/\/sign-in/);
});

test("a sales rep turns two-step login on, changes phones and turns it off", async ({ page }) => {
  test.setTimeout(150_000);
  const p = await person("sales_rep");
  await logIn(page, p, "/settings/security");
  await page.getByRole("button", { name: "Set up authenticator" }).click();
  await page.getByRole("button", { name: "Start setup" }).click();
  await expect(page.getByText("Enter your current password."), "an unlocked screen is not enough").toBeVisible();
  const stale = await page.context().newPage();
  await stale.goto("/settings/security");
  await stale.getByRole("button", { name: "Set up authenticator" }).click();
  await startSetup(page, p.password);
  const first = await connectApp(page);
  await expect(page.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await page.getByLabel("I have saved these recovery codes").check();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("10 of 10")).toBeVisible();
  await startSetup(stale, p.password);
  await expect(stale.getByText("Reload"), "a tab from before the setup says so").toBeVisible();
  await stale.close();
  await expect(page.getByText(/Connected on \w{3} \d/)).toBeVisible();

  await db((sql) => sql`update public.user_mfa_recovery_codes set used_at = now() where id in
    (select c.id from public.user_mfa_recovery_codes c join public.users u on u.id = c.user_id where u.email = ${p.email} limit 8)`);
  await page.reload();
  await expect(page.getByText("You have only 2 recovery codes left.")).toBeVisible();
  await screenCheck(page);

  await page.getByRole("button", { name: "Replace authenticator" }).click();
  const start = page.getByRole("button", { name: "Connect a new app" });
  const proof = page.locator("form").filter({ has: start });
  await proof.getByLabel("Current password").fill("wrong");
  await proof.getByLabel("6-digit code").fill(codeFor(first.secret));
  await start.click();
  await expect(page.getByText("That isn't your current password.")).toBeVisible();
  await proof.getByLabel("Current password").fill(p.password);
  await proof.getByLabel("6-digit code").fill(codeFor(first.secret));
  await start.click();
  const second = await connectApp(page);
  expect(second.secret).not.toBe(first.secret);
  await page.getByLabel("I have saved these recovery codes").check();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText("10 of 10")).toBeVisible();

  await page.getByRole("button", { name: "Turn off two-step login" }).click();
  const off = page.locator("form").filter({ has: page.getByRole("button", { name: "Turn it off" }) });
  await off.getByLabel("Current password").fill(p.password);
  await off.getByLabel("6-digit code").fill(codeFor(second.secret));
  await screenCheck(page);
  await off.getByRole("button", { name: "Turn it off" }).click();
  await expect(page.getByText("Two-step login is off.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Set up authenticator" })).toBeVisible();
  await page.goto("about:blank"); // no alert poll without cookies
  await page.context().clearCookies();
  await logIn(page, p, "/dashboard");
  await expect(page).toHaveURL(/\/dashboard$/);
});
