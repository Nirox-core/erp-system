import postgres from "postgres";
import { createClient } from "@supabase/supabase-js";

import { expect as baseExpect, expectNoHorizontalOverflow, screenCheck, setUpTwoStep, signIn, test, waitForNetworkQuiet } from "./fixtures";

/**
 * Phase 6.5: multi-image product create + category normalisation, sample CSV + bulk import,
 * Business & Tax profile (consecutive saves), My Profile for a sales rep, plan-downgrade lock, Help.
 * Runs against `next start` on desktop (1440) and mobile (390). Run with `--trace off` on the dev laptop.
 */

test.describe.configure({ timeout: Number(process.env.E2E_TIMEOUT ?? 600_000) });
test.use({
  actionTimeout: 120_000,
  navigationTimeout: 120_000,
  screenshot: "only-on-failure",
  launchOptions: { args: ["--disable-gpu", "--disable-extensions", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=384"] },
});
const expect = baseExpect.configure({ timeout: 60_000 });

const RUN = Date.now().toString(36).toUpperCase();
// 1x1 transparent PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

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

test.describe("catalog: multi-image create, category normalisation, bulk CSV", () => {
  test.describe.configure({ mode: "serial" });
  // One SKU pair per project (desktop and mobile share the workspace and RUN id).
  let sku = "";
  let newSku = "";
  test.beforeEach(({}, info) => {
    const tag = info.project.name.startsWith("mobile") ? "M" : "D";
    sku = `P65-${RUN}-${tag}`;
    newSku = `P65N-${RUN}-${tag}`;
  });

  test("create with 2 images and category 'cat dog'; next product can pick it", async ({ page }) => {
    await signIn(page, "admin", "/catalog");
    await screenCheck(page);
    await page.getByRole("button", { name: "Add product" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Master SKU").fill(sku);
    await drawer.getByLabel("Product name").fill("P65 Widget");
    await drawer.getByLabel("Cost price").fill("40");
    await drawer.getByLabel("Selling price").fill("100");

    await drawer.getByRole("combobox", { name: /Category/ }).click();
    await page.getByPlaceholder("Search or type a category").fill("  cat   dog  ");
    // First run creates the category; later runs find it already normalised in the list.
    await page.getByRole("button", { name: /^(Create "Cat Dog"|Cat Dog)$/ }).first().click();

    await drawer.getByLabel("Choose product images").setInputFiles([
      { name: "a.png", mimeType: "image/png", buffer: PNG },
      { name: "b.png", mimeType: "image/png", buffer: PNG },
    ]);
    await drawer.getByRole("button", { name: "Save changes" }).click();
    // Create + sequential image uploads succeed -> the drawer reopens on the saved product and offers stock.
    await page.waitForURL(/created=saved/, { timeout: 120_000 });
    await expect(drawer.getByRole("button", { name: "Add stock" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await expect
      .poll(
        () =>
          db(async (sql) => {
            const rows = await sql<{ category: string; images: number }[]>`
              select p.category, (select count(*)::int from public.product_images i where i.product_id = p.id) as images
              from public.products p where p.sku = ${sku}`;
            return rows.length === 1 ? `${rows[0].category}|${rows[0].images}` : `rows:${rows.length}`;
          }),
        { timeout: 90_000 }
      )
      .toBe("Cat Dog|2");

    // The new category is immediately selectable on the next product.
    await page.goto("/catalog?new=1");
    const next = page.getByRole("dialog");
    await next.getByRole("combobox", { name: /Category/ }).click();
    await page.getByPlaceholder("Search or type a category").fill("cat dog");
    await expect(page.getByRole("option", { name: "Cat Dog" })).toBeVisible();
    await screenCheck(page);
  });

  test("sample CSV download and bulk import: 1 new SKU + 1 existing SKU stock-only", async ({ page }) => {
    await signIn(page, "admin", "/catalog");
    const sample = await page.request.get("/catalog/import/sample");
    expect(sample.status()).toBe(200);
    expect(sample.headers()["content-type"]).toContain("text/csv");
    const sampleText = (await sample.text()).replace(/^\uFEFF/, "");
    const header = sampleText.split(/\r?\n/)[0];
    expect(header).toContain("sku");
    expect(sampleText).not.toMatch(/(^|,)"?[=+@]/m);

    await page.getByRole("button", { name: "Import CSV" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("link", { name: "Download sample CSV" })).toBeVisible();
    const csv = [
      "sku,name,category,selling_price,cost_price,stock_qty",
      `${newSku},P65 New Item,cat dog,150,60,5`,
      `${sku},SHOULD NOT OVERWRITE,Other,999,1,7`,
    ].join("\n");
    await drawer.getByLabel(/CSV file/).setInputFiles({ name: "import.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await drawer.getByRole("button", { name: "Run dry-run preview" }).click();
    await expect(drawer.getByText("Dry-run preview")).toBeVisible();
    await drawer.getByRole("button", { name: "Confirm import" }).click();
    await expect(drawer.getByText(/Import complete — 1 created, 1 stock-ins/)).toBeVisible({ timeout: 90_000 });

    const state = await db(async (sql) =>
      sql<{ sku: string; name: string; category: string; selling: string; qty: string }[]>`
        select p.sku, p.name, p.category, p.selling_price::text as selling,
               coalesce((select sum(b.available) from public.stock_balances b where b.product_id = p.id), 0)::text as qty
        from public.products p where p.sku in (${sku}, ${newSku}) order by p.sku`
    );
    const existing = state.find((r) => r.sku === sku)!;
    const created = state.find((r) => r.sku === newSku)!;
    expect(existing.name).toBe("P65 Widget");
    expect(existing.category).toBe("Cat Dog");
    expect(Number(existing.selling)).toBe(100);
    expect(Number(existing.qty)).toBe(7);
    expect(created.category).toBe("Cat Dog");
    expect(Number(created.qty)).toBe(5);
    await expectNoHorizontalOverflow(page);
  });
});

test.describe("settings: business profile, my profile, role gating", () => {
  test("tenant_admin saves the business profile twice in a row without a stale error", async ({ page }) => {
    await signIn(page, "admin", "/settings");
    const form = page.locator("form").filter({ has: page.locator("#bp-support-phone") });
    await expect(form).toBeVisible();
    for (const phone of [`+91 22 5550 ${String(Date.now()).slice(-4)}`, "+91 22 5550 9999"]) {
      await form.locator("#bp-support-phone").fill(phone);
      await form.getByRole("button", { name: "Save changes" }).click();
      await expect(form.getByText("Changes saved.")).toBeVisible({ timeout: 60_000 });
      await expect(form.getByText(/changed in another|stale|reload/i)).toHaveCount(0);
      await waitForNetworkQuiet(page);
    }
    // Invoice footer lives in exactly one place.
    await expect(page.locator('textarea[name="invoiceFooter"]')).toHaveCount(1);
    await screenCheck(page);
  });

  test("sales rep edits My Profile via the user menu and never sees the business profile", async ({ page }) => {
    await signIn(page, "sales", "/dashboard");
    await page.getByRole("button", { name: "Account" }).click();
    await page.getByRole("menuitem", { name: "My profile" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByLabel("Display name")).toBeVisible();
    await expect(page.locator("#bp-name")).toHaveCount(0);
    await expect(page.getByText("Business & tax profile")).toHaveCount(0);
    const name = `Sales Rep ${RUN}`;
    await page.getByLabel("Display name").fill(name);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Changes saved.")).toBeVisible();
    await db(async (sql) => {
      await sql`update public.users set full_name = 'Sales Rep' where email = 'sales@founder.test'`;
    });
    expect((await page.request.get("/settings/billing")).status()).toBe(403);
    await screenCheck(page);
  });
});

test.describe("billing downgrade lock + help", () => {
  test("upgrade Starter -> Growth in sandbox, Starter is then disabled", async ({ page }, info) => {
    const email = `p65-${info.project.name}-${Date.now()}@example.test`;
    const password = `P65-${Date.now()}-pass`;
    const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    expect((await admin.auth.admin.createUser({ email, password, email_confirm: true })).error).toBeNull();
    await page.goto("/sign-in");
    await page.getByLabel("Work email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/onboarding/);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await page.getByLabel("Business name").fill("P65 Traders");
    await page.getByLabel("Country of registration").selectOption("GB");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByLabel("Location code").fill("LDN-01");
    await page.getByLabel("Location name").fill("London DC");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Create workspace" }).click();
    await setUpTwoStep(page, password);
    await page.waitForURL(/\/dashboard/, { timeout: 60_000 });

    await page.goto("/settings/billing");
    await page.getByRole("button", { name: /Switch to Growth/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm plan change" }).click();
    await expect(page.getByText("Plan updated.")).toBeVisible();
    const starter = page.getByRole("button", { name: /smaller plan|Moving to a smaller plan/ }).first();
    await expect(starter).toBeDisabled();
    await expect(page.getByRole("button", { name: /Switch to Starter/ })).toHaveCount(0);
    await screenCheck(page);
  });

  test("help: open via shell button, filter, and role-gated CTAs", async ({ page }) => {
    await signIn(page, "viewer", "/dashboard");
    // On a phone it is in the menu: the top bar has no room for it.
    if ((page.viewportSize()?.width ?? 0) < 640) await page.getByRole("button", { name: "Open navigation" }).click();
    await page.getByRole("link", { name: "Help", exact: true }).first().click();
    await expect(page).toHaveURL(/\/help$/);
    await expect(page.getByRole("heading", { level: 1, name: "Help & Getting Started" })).toBeVisible();
    // Viewer has no catalog.manage / settings.view: no dead links to 403 routes.
    await expect(page.getByRole("link", { name: "Download sample CSV" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Go to Settings" })).toHaveCount(0);
    await page.getByLabel("Search guides").fill("zzz-no-such-topic");
    await expect(page.getByText("No guides match your search.")).toBeVisible();
    await page.getByLabel("Search guides").fill("stock");
    await expect(page.getByRole("heading", { name: "Stock & warehouses" })).toBeVisible();
    await screenCheck(page);

  });

  test("help: tenant admin sees the CSV sample and settings CTAs", async ({ page }) => {
    await signIn(page, "admin", "/help");
    await expect(page.getByRole("link", { name: "Download sample CSV" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Go to Settings" })).toBeVisible();
    await screenCheck(page);
  });

  test("unauthenticated /help redirects to sign-in", async ({ page }) => {
    await page.goto("/help");
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fhelp/);
  });
});
