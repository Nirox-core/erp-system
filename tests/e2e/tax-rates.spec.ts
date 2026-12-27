import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
type Config = Record<string, unknown>;

/** Loopback migration owner (scripts/local-env.mjs), only to set up and restore the tax profile. */
async function withOwner<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}
const writeConfig = (config: Config) =>
  withOwner(
    (sql) => sql`update public.tax_profiles set config = ${sql.json(config as never)} where tenant_id = ${TENANT_ONE} and is_default`
  );

test.describe("settings: tax rates", () => {
  let original: Config;
  let base: Config;

  test.beforeAll(async () => {
    const rows = await withOwner(
      (sql) => sql<{ config: Config }[]>`select config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default`
    );
    original = rows[0]!.config;
    base = { ...original };
    delete base.default_rate;
    delete base.rates;
  });
  test.afterAll(async () => {
    if (original) await writeConfig(original);
  });

  test("admin: notice, starter, row errors, save, reload", async ({ page }) => {
    await writeConfig(base);
    await signIn(page, "admin", "/dashboard");
    await expect(page.getByText("Set your tax rate")).toBeVisible();
    await screenCheck(page);
    await page.getByRole("link", { name: "Open tax rates" }).click();
    await expect(page.getByRole("heading", { name: "Tax rates", level: 1 })).toBeVisible();

    // Nothing saved yet: an empty default rate is refused next to its field.
    await page.getByRole("button", { name: "Save tax rates" }).click();
    await expect(page.getByLabel("Default rate (%)")).toHaveAttribute("aria-invalid", "true");

    await page.getByRole("button", { name: "Fill in common India GST rates" }).click();
    await expect(page.getByLabel("Default rate (%)")).toHaveValue("18");
    await page.getByRole("button", { name: "Add code" }).click();
    await page.getByLabel("Code, row 5").fill("gst5");
    await page.getByLabel("Rate in percent, row 5").fill("101");
    await page.getByRole("button", { name: "Save tax rates" }).click();
    await expect(page.getByText("This code is already in the list.", { exact: true })).toBeVisible();
    await expect(page.getByText("Enter a rate from 0 to 100, with at most 2 decimals.", { exact: true })).toBeVisible();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("tax-errors.png"), fullPage: true });

    await page.getByRole("button", { name: "Remove gst5", exact: true }).click();
    await page.getByRole("button", { name: "Save tax rates" }).click();
    await expect(page.getByText("Tax rates saved. New sales use them from now on.")).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Code, row 2")).toHaveValue("GST5");
    await expect(page.getByLabel("Rate in percent, row 2")).toHaveValue("5");
    await page.screenshot({ path: test.info().outputPath("tax-saved.png"), fullPage: true });

    await page.goto("/dashboard");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByText("Set your tax rate")).toHaveCount(0);
  });

  test("operations can look but not save", async ({ page }) => {
    await writeConfig({ ...base, default_rate: "18", rates: { GST5: "5" } });
    await signIn(page, "ops", "/settings/tax");
    await expect(page.getByText("Only Tenant Admins can change tax rates.")).toBeVisible();
    await expect(page.getByLabel("Default rate (%)")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Save tax rates" })).toHaveCount(0);
    await screenCheck(page);
  });

  test("sales reps are refused", async ({ page, consoleGuard }) => {
    consoleGuard.allow(/403/);
    await signIn(page, "sales", "/dashboard");
    expect((await page.request.get("/settings/tax")).status()).toBe(403);
  });
});
