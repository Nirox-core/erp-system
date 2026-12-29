import { createClient } from "@supabase/supabase-js";

import { currentCaptureAt, expect, finishEmailChallenge, resetLocalEmailOtpState, screenCheck, setUpTwoStep, signIn, test, waitForNetworkQuiet } from "./fixtures";

/** Each project (1440 / 390) runs the whole file; screens are checked for overflow + console. */

test.describe("auth screens", () => {
  test("sign-in and sign-up render cleanly", async ({ page }) => {
    await page.goto("/sign-in");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in" })).toBeVisible();
    await screenCheck(page);
    await page.goto("/sign-up");
    await expect(page.getByRole("heading", { level: 1, name: "Create your account" })).toBeVisible();
    await screenCheck(page);
  });

  test("unauthenticated dashboard redirects to sign-in", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fdashboard/);
  });

  test("wrong password shows an error, not a crash", async ({ page }) => {
    await page.goto("/sign-in");
    await page.getByLabel("Work email").fill("admin@founder.test");
    await page.getByLabel("Password").fill("definitely-wrong-password");
    await page.getByRole("button", { name: "Sign in" }).click();
    // First run compiles the action on the dev server; allow for that.
    await expect(page.getByText("That email and password don't match.")).toBeVisible({ timeout: 45_000 });
  });
});

test.describe("executive dashboard", () => {
  test("tenant admin sees KPIs, charts, tables, and can export CSV", async ({ page }) => {
    await signIn(page, "admin");
    await expect(page).toHaveURL(/\/dashboard/);
    await expect(page.getByRole("heading", { level: 1, name: "Executive overview" })).toBeVisible();
    await expect(page.getByText("Net revenue", { exact: true })).toBeVisible();
    await expect(page.getByRole("img", { name: "Revenue trend chart" }).locator("svg").first()).toBeVisible();
    await expect(page.getByRole("img", { name: "Revenue by channel chart" }).locator("svg").first()).toBeVisible();
    await expect(page.getByText("Below reorder point")).toBeVisible();
    await expect(page.getByText("FND-MUG-350")).toBeVisible();
    await screenCheck(page);

    const res = await page.request.get("/dashboard/export");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/csv");
    expect(res.headers()["x-audit-action"]).toBe("export.csv");
    const body = await res.text();
    expect(body.split("\r\n")[0]).toBe("section,key,revenue,orders,currency");
    expect(body).toContain(",INR");
  });

  test("sales rep sees operational KPIs without company financials and cannot export", async ({ page }) => {
    await signIn(page, "sales");
    await expect(page.getByText("Revenue figures are visible to Tenant Admins")).toBeVisible();
    await expect(page.getByText("Net revenue", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Export CSV" })).toHaveCount(0);
    await screenCheck(page);
    const res = await page.request.get("/dashboard/export");
    expect(res.status()).toBe(403);
  });
});

test.describe("billing & settings", () => {
  test("tenant admin billing page shows the internal founder plan and usage meters", async ({ page }) => {
    await signIn(page, "admin", "/settings/billing");
    await expect(page.getByRole("heading", { level: 1, name: "Billing & usage" })).toBeVisible();
    await expect(page.getByText("Founder / internal plan")).toBeVisible();
    await expect(page.getByRole("meter").first()).toBeVisible();
    await screenCheck(page);
  });

  test("workspace and team settings render for the admin", async ({ page }) => {
    await signIn(page, "admin", "/settings");
    await expect(page.getByText("Workspace & branding").first()).toBeVisible();
    await expect(page.getByText("WH-MUM-01")).toBeVisible();
    await screenCheck(page);
    await page.goto("/settings/team");
    await expect(page.getByRole("heading", { level: 1, name: "Team" })).toBeVisible();
    await expect(page.getByText("ops@founder.test")).toBeVisible();
    await screenCheck(page);
  });
});

test.describe("action log (/settings/audit-log)", () => {
  test("admin: table, filters, diff drawer, CSV export logged as audit_log.exported", async ({ page }) => {
    await signIn(page, "admin", "/settings/audit-log");
    await expect(page.getByRole("heading", { level: 1, name: "Action log" })).toBeVisible();
    await screenCheck(page);

    // Filter to the seeded billing change and open its diff drawer.
    await page.locator('input[name="action"]').fill("billing.plan_changed");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page).toHaveURL(/action=billing\.plan_changed/);
    await waitForNetworkQuiet(page); // GET form = full navigation; wait for hydration
    await page.getByRole("button", { name: "View" }).first().click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("billing.plan_changed")).toBeVisible();
    await expect(drawer.getByText("founder_internal").first()).toBeVisible();
    await page.keyboard.press("Escape");

    // CSV export through the real route; it must write audit_log.exported in the same tx.
    const res = await page.request.get("/settings/audit-log/export?action=billing.plan_changed");
    expect(res.status()).toBe(200);
    expect(res.headers()["x-audit-action"]).toBe("audit_log.exported");
    expect(await res.text()).toContain("billing.plan_changed");

    await page.goto("/settings/audit-log?action=audit_log.exported");
    await expect(page.getByRole("cell", { name: "audit_log.exported" }).first()).toBeVisible();
  });

  test("operations manager: sees operational entries but never billing/auth/member rows", async ({ page }) => {
    await signIn(page, "ops");
    // Produce an operational entry visible to ops (export.csv).
    expect((await page.request.get("/dashboard/export")).status()).toBe(200);
    await page.goto("/settings/audit-log");
    await expect(page.getByRole("heading", { level: 1, name: "Action log" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "export.csv" }).first()).toBeVisible();
    const table = page.getByRole("table");
    await expect(table.getByText(/^billing\./)).toHaveCount(0);
    await expect(table.getByText(/^auth\./)).toHaveCount(0);
    await expect(table.getByText(/^member\./)).toHaveCount(0);
    await page.goto("/settings/audit-log?action=billing.plan_changed");
    await expect(page.getByText("No action log entries match these filters.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Export CSV" })).toHaveCount(0);
    expect((await page.request.get("/settings/audit-log/export")).status()).toBe(403);
    await screenCheck(page);
  });

  for (const role of ["sales", "viewer"] as const) {
    test(`${role}: action log and billing return HTTP 403`, async ({ page, consoleGuard }) => {
      consoleGuard.allow(/status of 403/);
      await signIn(page, role);
      // /settings itself is open to every member (My Profile); its admin sections stay gated.
      for (const path of ["/settings/audit-log", "/settings/billing"]) {
        const res = await page.goto(path);
        expect(res?.status(), path).toBe(403);
        await expect(page.getByText("Access denied")).toBeVisible();
        await screenCheck(page);
      }
      expect((await page.request.get("/settings/audit-log/export")).status()).toBe(403);
      const settings = await page.goto("/settings");
      expect(settings?.status()).toBe(200);
      await expect(page.getByLabel("Display name")).toBeVisible();
      await expect(page.getByText("Business & tax profile")).toHaveCount(0);
    });
  }
});

test.describe("/admin is super_admin only", () => {
  test("non platform admins get 403 for /admin and /admin/audit-logs", async ({ page, consoleGuard }) => {
    consoleGuard.allow(/status of 403/);
    await signIn(page, "ops");
    for (const path of ["/admin", "/admin/audit-logs"]) {
      const res = await page.goto(path);
      expect(res?.status(), path).toBe(403);
    }
  });

  test("platform admin can open /admin", async ({ page }) => {
    await signIn(page, "admin", "/admin");
    const res = await page.goto("/admin");
    expect(res?.status()).toBe(200);
  });
});

test.describe("onboarding wizard", () => {
  test("new user completes the 4 steps, lands on the dashboard, and switches plan in sandbox", async ({ page }, info) => {
    const email = `onb-${info.project.name}-${Date.now()}@example.test`;
    const password = `Onb-${Date.now()}-pass`;
    const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    expect(error).toBeNull();

    await page.goto("/sign-in");
    await page.getByLabel("Work email").fill(email);
    await page.getByLabel("Password").fill(password);
    await resetLocalEmailOtpState(email);
    const challengeSince = (await currentCaptureAt()) + 1;
    await page.getByRole("button", { name: "Sign in" }).click();
    await finishEmailChallenge(page, email, challengeSince);
    await expect(page).toHaveURL(/\/onboarding/);
    // A plain page first: one button, no form.
    await expect(page.getByRole("button", { name: "Create workspace" })).toBeVisible();
    await expect(page.getByLabel("Business name")).toHaveCount(0);
    await screenCheck(page);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Set up your workspace" })).toBeVisible();
    await expect(page.getByLabel("Business name")).toBeFocused();
    await screenCheck(page);

    // Step 1: validation then profile.
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByText("Check this field.").first()).toBeVisible();
    await page.getByLabel("Business name").fill("Northwind Traders");
    await page.getByLabel("Country of registration").selectOption("GB");
    await page.getByRole("button", { name: "Continue" }).click();

    // Step 2: GB preset applied (GBP, Europe/London, UK VAT).
    await expect(page.getByLabel("Base currency")).toHaveValue("GBP");
    await expect(page.getByLabel("Tax regime")).toHaveValue("UK_VAT");
    await screenCheck(page);
    await page.getByRole("button", { name: "Continue" }).click();

    // Step 3: first location.
    await page.getByLabel("Location code").fill("LDN-01");
    await page.getByLabel("Location name").fill("London DC");
    await page.getByRole("button", { name: "Continue" }).click();

    // Step 4: sandbox + review, then create.
    await expect(page.getByText("Start in Sandbox Mode")).toBeVisible();
    await screenCheck(page);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await setUpTwoStep(page, password);
    await page.waitForURL(/\/dashboard/, { timeout: 60_000 });
    await expect(page.getByRole("heading", { level: 1, name: "Executive overview" })).toBeVisible();
    await screenCheck(page);

    // Billing: Starter trial -> Growth via the Stripe sandbox simulator (GBP).
    await page.goto("/settings/billing");
    await expect(page.getByText("Stripe sandbox simulator")).toBeVisible();
    await page.getByRole("button", { name: /Switch to Growth/ }).click();
    const confirm = page.getByRole("dialog");
    await expect(confirm.getByText("Switch to Growth?")).toBeVisible();
    await confirm.getByRole("button", { name: "Confirm plan change" }).click();
    await expect(page.getByText("Plan updated.")).toBeVisible();
    await screenCheck(page);

    await page.goto("/settings/audit-log?action=billing.plan_changed");
    await expect(page.getByRole("cell", { name: "billing.plan_changed" }).first()).toBeVisible();
  });

  test("'connect channels later' workspace: billing explains why plan switching is off", async ({ page }, info) => {
    const email = `later-${info.project.name}-${Date.now()}@example.test`;
    const password = `Later-${Date.now()}-pass`;
    const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    expect((await admin.auth.admin.createUser({ email, password, email_confirm: true })).error).toBeNull();

    await page.goto("/sign-in");
    await page.getByLabel("Work email").fill(email);
    await page.getByLabel("Password").fill(password);
    await resetLocalEmailOtpState(email);
    const challengeSince = (await currentCaptureAt()) + 1;
    await page.getByRole("button", { name: "Sign in" }).click();
    await finishEmailChallenge(page, email, challengeSince);
    await expect(page).toHaveURL(/\/onboarding/);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await page.getByLabel("Business name").fill("Later Traders");
    await page.getByLabel("Country of registration").selectOption("IN");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByLabel("Base currency")).toHaveValue("INR");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Location code").fill("BLR-01");
    await page.getByLabel("Location name").fill("Bengaluru DC");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByText("Connect channels later").click();
    await page.getByRole("button", { name: "Create workspace" }).click();
    await setUpTwoStep(page, password);
    await page.waitForURL(/\/dashboard/, { timeout: 60_000 });

    await page.goto("/settings/billing");
    await expect(page.getByRole("status").getByText("Plan changes need live billing")).toBeVisible();
    await expect(page.getByText(/requires live Razorpay billing/)).toBeVisible();
    await expect(page.getByText(/create a workspace in Sandbox Mode/)).toBeVisible();
    // Blocked plans show the reason as the (disabled) button label instead of "Switch to ...".
    await expect(page.getByRole("button", { name: "Plan changes need live billing" }).first()).toBeDisabled();
    await expect(page.getByRole("button", { name: /^Switch to / })).toHaveCount(0);
    await screenCheck(page);
  });
});
