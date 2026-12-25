import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
type Config = Record<string, unknown>;

/** Loopback migration owner (scripts/local-env.mjs), only to set up old data and restore the tax profile. */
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

test.describe("tax codes on products", () => {
  let original: Config;
  let tag: string;

  test.beforeAll(async ({}, info) => {
    tag = `E2ETC-${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    original = (
      await withOwner(
        (sql) => sql<{ config: Config }[]>`select config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default`
      )
    )[0]!.config;
    await writeConfig({ ...original, default_rate: "18", rates: { GST5: "5", GST12: "12" } });
  });
  test.afterAll(async () => {
    if (original) await writeConfig(original);
    // Stocked products cannot be deleted; without a code they do not raise the banner in the local app.
    await withOwner(
      (sql) => sql`update public.products set tax_code = null where tenant_id = ${TENANT_ONE} and sku like ${`${tag}-NEW%`}`
    );
    await withOwner(
      (sql) => sql`update public.products set deleted_at = now() where tenant_id = ${TENANT_ONE} and sku like ${`${tag}-OLD%`} and deleted_at is null`
    );
  });

  test("create shows details only, then offers stock; unsaved edits survive a tab switch", async ({ page }) => {
    await signIn(page, "ops", "/catalog?new=1");
    const drawer = page.getByRole("dialog").first();
    await expect(drawer.getByLabel("Master SKU")).toBeVisible();
    await expect(drawer.getByRole("tab")).toHaveCount(0);
    await expect(drawer.getByText("Tax profile")).toHaveCount(0);
    await drawer.getByLabel("Master SKU").fill(`${tag}-NEW`);
    await drawer.getByLabel("Product name").fill("Tax code widget");
    await drawer.getByLabel("Selling price").fill("100");
    await expect(drawer.getByLabel("Tax code").locator("option")).toHaveText(["No code · default 18%", "GST5 · 5%", "GST12 · 12%"]);
    await drawer.getByLabel("Tax code").selectOption("GST5");
    await screenCheck(page);
    await drawer.getByRole("button", { name: "Save changes" }).click();

    await page.waitForURL(/created=saved/);
    await expect(drawer.getByText("Changes saved.")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("created.png") });
    await drawer.getByRole("button", { name: "Add stock" }).click();
    await expect(drawer.getByRole("tab", { name: "Inventory" })).toHaveAttribute("aria-selected", "true");
    await drawer.getByRole("button", { name: /^Adjust / }).first().click();
    const sheet = page.getByRole("dialog").last();
    await sheet.getByLabel("Movement").selectOption("receipt");
    await sheet.getByLabel("Quantity change").fill("7");
    await sheet.getByLabel("Reason").fill("First stock");
    await sheet.getByRole("button", { name: "Apply" }).click();
    // The sheet closes itself; the table behind it shows the new stock.
    await expect(drawer.getByRole("cell", { name: "7", exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("dialog")).toHaveCount(1);

    await drawer.getByRole("tab", { name: "Details" }).click();
    await drawer.getByLabel("Product name").fill("Typed but not saved");
    await drawer.getByLabel("Tax code").selectOption("GST12");
    for (const tab of ["Inventory", "History", "Details"]) {
      await drawer.getByRole("tab", { name: tab }).click();
      await expect(drawer.getByLabel("Product name")).toBeVisible({ visible: tab === "Details" });
    }
    await expect(drawer.getByLabel("Product name")).toHaveValue("Typed but not saved");
    await expect(drawer.getByLabel("Tax code")).toHaveValue("GST12");
    // Twice in a row: the second save uses the version returned by the first.
    for (const name of ["Saved once", "Saved twice"]) {
      await drawer.getByLabel("Product name").fill(name);
      await drawer.getByRole("button", { name: "Save changes" }).click();
      await expect(drawer.getByRole("paragraph").filter({ hasText: name }).first()).toBeVisible({ timeout: 30_000 });
      await expect(drawer.getByText("Changes saved.")).toBeVisible();
    }
  });

  test("an edit made while someone else saved is refused, not overwritten", async ({ page }) => {
    await withOwner((sql) => sql`
      insert into public.products (tenant_id, sku, name, selling_price) values (${TENANT_ONE}, ${`${tag}-STALE`}, 'Shared item', 100)`);
    await signIn(page, "ops", `/catalog?q=${tag}-STALE`);
    await page.getByRole("button", { name: `${tag}-STALE`, exact: true }).click();
    const drawer = page.getByRole("dialog").first();
    await drawer.getByLabel("Product name").fill("My edit");
    await withOwner((sql) => sql`update public.products set brand = 'Other person' where tenant_id = ${TENANT_ONE} and sku = ${`${tag}-STALE`}`);
    // Adding stock re-reads the page behind the form; that must not make the old form look current.
    await drawer.getByRole("tab", { name: "Inventory" }).click();
    await drawer.getByRole("button", { name: /^Adjust / }).first().click();
    const sheet = page.getByRole("dialog").last();
    await sheet.getByLabel("Movement").selectOption("receipt");
    await sheet.getByLabel("Quantity change").fill("3");
    await sheet.getByLabel("Reason").fill("Count");
    await sheet.getByRole("button", { name: "Apply" }).click();
    // The sheet closes itself; the table behind it shows the new stock.
    await expect(drawer.getByRole("cell", { name: "3", exact: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await drawer.getByRole("tab", { name: "Details" }).click();
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.getByRole("alert")).toBeVisible({ timeout: 30_000 });
    const [row] = await withOwner((sql) => sql`select name, brand from public.products where tenant_id = ${TENANT_ONE} and sku = ${`${tag}-STALE`}`);
    expect([row!.name, row!.brand]).toEqual(["Shared item", "Other person"]);
  });

  test("banner, unknown-code filter, old code kept, bulk fix clears the banner", async ({ page }) => {
    const [other] = await withOwner(async (sql) => {
      await sql`
        insert into public.products (tenant_id, sku, name, selling_price, tax_code)
        select ${TENANT_ONE}, ${`${tag}-OLD`} || n, 'Old code item ' || n, 100, 'OLDVAT' from generate_series(1, 2) n`;
      return sql<{ n: number }[]>`
        select count(*)::int as n from public.products
        where tenant_id = ${TENANT_ONE} and deleted_at is null and tax_code is not null
          and lower(btrim(tax_code)) not in ('gst5', 'gst12', 'oldvat')`;
    });
    expect(other!.n, "no other unknown codes in the seed").toBe(0);

    await signIn(page, "ops", "/dashboard");
    const banner = page.getByText("2 products use a tax code with no rate");
    await expect(banner).toBeVisible();
    await screenCheck(page);
    await page.getByRole("link", { name: "Show products" }).click();
    await expect(page).toHaveURL(/\/catalog\?tax=unknown/);
    await expect(page.getByLabel("Tax code", { exact: true })).toHaveValue("unknown");
    await expect(page.getByRole("button", { name: new RegExp(`^${tag}-OLD`) })).toHaveCount(2);
    await expect(page.getByText("No rate", { exact: true })).toHaveCount(2);
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("unknown-list.png"), fullPage: true });

    await page.getByRole("button", { name: `${tag}-OLD1`, exact: true }).click();
    const drawer = page.getByRole("dialog").first();
    await expect(drawer.getByLabel("Tax code")).toHaveValue("OLDVAT");
    await expect(drawer.getByText(/OLDVAT has no rate, so sales use the default rate \(18%\)/)).toBeVisible();
    await drawer.getByLabel("Tax code").scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("unknown-drawer.png") });
    await drawer.getByLabel("Brand").fill("Acme");
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.getByRole("checkbox", { name: "Select all rows on this page" }).check();
    await page.getByLabel("Tax code for the selected products").selectOption("code:GST5");
    await screenCheck(page);
    await page.getByRole("button", { name: "Set tax code" }).click();
    await expect(page.getByText("Tax code set on 2 products.")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("No products match these filters.")).toBeVisible();
    await expect(banner).toHaveCount(0);
    await page.goto(`/catalog?tax=code:gst5&q=${tag}-OLD`);
    await expect(page.getByLabel("Tax code", { exact: true })).toHaveValue("code:GST5");
    await expect(page.getByRole("cell", { name: "GST5 · 5%" })).toHaveCount(2);
  });

  test("other roles see the tax column but no banner and no bulk change", async ({ page }) => {
    await withOwner((sql) => sql`
      insert into public.products (tenant_id, sku, name, selling_price, tax_code) values (${TENANT_ONE}, ${`${tag}-OLDV`}, 'Viewer item', 100, 'OLDVAT')`);
    await signIn(page, "viewer", `/catalog?q=${tag}-OLDV`);
    await expect(page.getByText("No rate", { exact: true })).toBeVisible();
    await expect(page.getByText(/uses? a tax code with no rate/)).toHaveCount(0);
    await page.getByRole("checkbox", { name: `Select ${tag}-OLDV` }).check();
    await expect(page.getByRole("button", { name: "Set tax code" })).toHaveCount(0);
  });
});
