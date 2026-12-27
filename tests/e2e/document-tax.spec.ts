import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
type Config = Record<string, unknown>;

/** Loopback migration owner (scripts/local-env.mjs), only to set up stock and old codes and to restore the tax profile. */
async function withOwner<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}
const writeConfig = (config: Config) =>
  withOwner((sql) => sql`update public.tax_profiles set config = ${sql.json(config as never)} where tenant_id = ${TENANT_ONE} and is_default`);
const addStock = (sku: string) =>
  withOwner(
    (sql) => sql`
      insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
      select p.tenant_id, w.id, p.id, 'available', 50, 0, 'opening', 'e2e-dt-' || p.id || w.id
      from public.products p join public.warehouses w on w.tenant_id = p.tenant_id
      where p.tenant_id = ${TENANT_ONE} and p.sku = ${sku}`
  );

/** New order form with one line already priced. */
async function startOrder(page: Page, sku: string, buyer: string) {
  await page.goto("/orders?new=1");
  const form = page.getByRole("dialog");
  await form.getByLabel("Add SKU").fill(sku);
  await form.getByLabel("Add SKU").press("Enter");
  await expect(form.getByTestId("line-tax")).toBeVisible({ timeout: 30_000 });
  await form.getByLabel("Customer name").fill(buyer);
  await form.getByLabel("Place of supply").fill("27");
  await form.getByLabel("Confirm and reserve stock").check();
  return form;
}
async function createOrder(page: Page): Promise<string> {
  await page.getByRole("dialog").getByRole("button", { name: "Create order" }).click();
  await page.waitForURL(/orderId=/, { timeout: 60_000 });
  return new URL(page.url()).searchParams.get("orderId")!;
}

test.describe("tax on orders, quotations and POS", () => {
  let original: Config;
  let base: Config;
  let tag: string;

  test.beforeAll(async ({}, info) => {
    tag = `E2EDT-${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    original = (
      await withOwner((sql) => sql<{ config: Config }[]>`select config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default`)
    )[0]!.config;
    base = { ...original, home_region: "27", prices_include_tax: false, default_rate: "18", rates: { GST5: "4", GST12: "12" } };
  });
  test.beforeEach(() => writeConfig(base));
  test.afterAll(async () => {
    if (original) await writeConfig(original);
    // Sold products cannot be deleted; without a code they do not raise the banner in the local app.
    await withOwner((sql) => sql`update public.products set tax_code = null where tenant_id = ${TENANT_ONE} and sku like ${`${tag}%`}`);
  });

  test("scenario 1: 5% product and order; a new rate leaves the old order and its invoice alone", async ({ page }) => {
    const sku = `${tag}-FIVE`;
    const setRate = async (rate: string) => {
      await page.goto("/settings/tax");
      await page.getByLabel("Rate in percent, row 1").fill(rate);
      await page.getByRole("button", { name: "Save tax rates" }).click();
      await expect(page.getByText("Tax rates saved. New sales use them from now on.")).toBeVisible();
    };
    await signIn(page, "admin", "/settings/tax");
    await setRate("5");
    await page.goto("/catalog?new=1");
    const product = page.getByRole("dialog").first();
    await product.getByLabel("Master SKU").fill(sku);
    await product.getByLabel("Product name").fill("Five percent widget");
    await product.getByLabel("Selling price").fill("100");
    await product.getByLabel("Tax code").selectOption({ label: "GST5 · 5%" });
    await product.getByRole("button", { name: "Save changes" }).click();
    await page.waitForURL(/created=saved/);
    await addStock(sku);

    const form = await startOrder(page, sku, `Buyer ${tag}`);
    await expect(form.getByTestId("line-tax")).toHaveText("Tax GST5 · 5%");
    await screenCheck(page);
    const orderId = await createOrder(page);
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByTestId("line-tax")).toHaveText("Tax GST5 · 5%");
    await expect(drawer.getByText("₹105.00").first()).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Change tax" })).toBeVisible();
    await drawer.getByLabel("Document type").selectOption("tax_invoice");
    await drawer.getByRole("button", { name: "Issue document" }).click();
    await expect(drawer.getByText(/ issued\.$/)).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByText(/An invoice is issued, so the tax can't change here/)).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Change tax" })).toHaveCount(0);

    await setRate("6");
    await page.goto(`/orders?orderId=${orderId}`);
    await expect(drawer.getByTestId("line-tax")).toHaveText("Tax GST5 · 5%");
    await expect(drawer.getByText("₹105.00").first()).toBeVisible();
    const [invoice] = await withOwner((sql) => sql<{ id: string }[]>`select id from public.invoices where order_id = ${orderId}`);
    await page.goto(`/invoices?invoiceId=${invoice!.id}`);
    await expect(drawer.getByTestId("line-tax")).toHaveText("Tax GST5 · 5%");
    await expect(drawer.getByText("₹105.00").first()).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Change tax" })).toHaveCount(0);
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("invoice.png") });

    const next = await startOrder(page, sku, `Buyer ${tag}`);
    await expect(next.getByTestId("line-tax")).toHaveText("Tax GST5 · 6%");
  });

  test("scenario 2: unknown code warns, sells, is listed and checked; fixing it clears the banner", async ({ page }) => {
    const sku = `${tag}-OLD`;
    await withOwner((sql) => sql`
      insert into public.products (tenant_id, sku, name, selling_price, tax_code) values (${TENANT_ONE}, ${sku}, 'Old code widget', 100, 'OLDVAT')`);
    await addStock(sku);
    await signIn(page, "ops", "/dashboard");
    const banner = page.getByText(/uses? a tax code with no rate/);
    await expect(banner).toBeVisible();

    const form = await startOrder(page, sku, `Old ${tag}`);
    await expect(form.getByText("OLDVAT has no rate, so the default 18% is used.")).toBeVisible();
    await form.getByTestId("line-tax").scrollIntoViewIfNeeded();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("order-fallback.png") });
    const orderId = await createOrder(page);
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("Its code had no rate, so the default rate was used.")).toBeVisible();
    await expect(drawer.getByText("₹118.00").first()).toBeVisible();

    const openList = async () => {
      await page.goto(`/orders?q=${encodeURIComponent(`Old ${tag}`)}`);
      await page.getByLabel("Tax", { exact: true }).selectOption({ label: "Check tax" });
      await page.getByRole("button", { name: "Apply filters" }).click();
      await expect(page).toHaveURL(/tax=check/);
    };
    await openList();
    await expect(page.getByText("1–1 of 1")).toBeVisible();
    await expect(page.getByRole("cell").getByText("Check tax")).toBeVisible();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("check-tax-list.png"), fullPage: true });
    await page.goto(`/orders?orderId=${orderId}`);
    await expect(drawer.getByRole("heading", { name: "Check the tax on this order" })).toBeVisible();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("order-check.png") });
    await drawer.getByRole("button", { name: "Mark as checked" }).click();
    await expect(drawer.getByText("Marked as checked.")).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByRole("button", { name: "Mark as checked" })).toHaveCount(0);
    await expect(drawer.getByText("₹118.00").first()).toBeVisible();
    await openList();
    await expect(page.getByText("No orders match these filters.")).toBeVisible();

    await page.goto(`/catalog?tax=unknown&q=${sku}`);
    await page.getByRole("checkbox", { name: "Select all rows on this page" }).check();
    await page.getByLabel("Tax code for the selected products").selectOption("code:GST12");
    await page.getByRole("button", { name: "Set tax code" }).click();
    await expect(page.getByText("Tax code set on 1 product.")).toBeVisible({ timeout: 30_000 });
    await expect(banner).toHaveCount(0);
    const next = await startOrder(page, sku, `Old ${tag}`);
    await expect(next.getByTestId("line-tax")).toHaveText("Tax GST12 · 12%");
  });

  test("change tax on a new order and on a saved one, with or without a reason", async ({ page }) => {
    const sku = `${tag}-CHG`;
    await withOwner((sql) => sql`
      insert into public.products (tenant_id, sku, name, selling_price, tax_code) values (${TENANT_ONE}, ${sku}, 'Change widget', 100, 'GST12')`);
    await addStock(sku);
    await signIn(page, "ops", "/orders");
    const form = await startOrder(page, sku, `Change ${tag}`);
    await expect(form.getByLabel("Tax code").locator("option")).toHaveText(["Use the product's tax code", "GST5 · 4%", "GST12 · 12%"]);
    await form.getByLabel("Tax code").selectOption("GST5");
    // The reason is optional, but a half-typed one is refused.
    await form.getByLabel("Reason (optional)").fill("ab");
    await form.getByRole("button", { name: "Create order" }).click();
    await expect(form.getByLabel("Reason (optional)")).toHaveAttribute("aria-invalid", "true");
    await form.getByLabel("Reason (optional)").fill("Book, not stationery");
    await expect(form.getByTestId("line-tax")).toHaveText("Tax GST5 · 4%", { timeout: 30_000 });
    await form.getByLabel("Reason (optional)").scrollIntoViewIfNeeded();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("order-override.png") });
    await createOrder(page);

    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("Changed by hand: Book, not stationery")).toBeVisible();
    await expect(drawer.getByText("₹104.00").first()).toBeVisible();
    await drawer.getByRole("button", { name: "Change tax" }).click();
    await expect(drawer.getByRole("button", { name: "Save tax" })).toBeDisabled();
    await drawer.getByLabel("Tax code").selectOption("GST12");
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("saved-override.png") });
    await drawer.getByRole("button", { name: "Save tax" }).click();
    await expect(page.getByText("Tax changed. The order total is updated.")).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByText("₹112.00").first()).toBeVisible();
    await expect(drawer.getByText("Changed by hand", { exact: true })).toBeVisible();
  });

  test("quotation: an override is saved, reloads when edited, and a rep only sees it", async ({ page, browser }) => {
    const sku = `${tag}-QUO`;
    await withOwner((sql) => sql`
      insert into public.products (tenant_id, sku, name, selling_price, tax_code) values (${TENANT_ONE}, ${sku}, 'Quote widget', 100, 'GST12')`);
    await signIn(page, "ops", "/quotations?new=1");
    const drawer = page.getByRole("dialog").first();
    await drawer.getByLabel("Buyer name").fill(`Quote ${tag}`);
    await drawer.getByLabel("Add product").fill(sku);
    await drawer.getByLabel("Add product").press("Enter");
    await expect(drawer.getByTestId("line-tax")).toContainText("Tax GST12 · 12%", { timeout: 30_000 });
    await drawer.getByLabel("Tax code").selectOption("GST5");
    await drawer.getByLabel("Reason (optional)").fill("Agreed rate");
    await expect(drawer.getByTestId("line-tax")).toContainText("Tax GST5 · 4%", { timeout: 30_000 });
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("quote-override.png") });
    await drawer.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL(/quotationId=/, { timeout: 60_000 });
    await page.reload();
    await expect(drawer.getByLabel("Tax code")).toHaveValue("GST5");
    await expect(drawer.getByLabel("Reason (optional)")).toHaveValue("Agreed rate");

    const id = new URL(page.url()).searchParams.get("quotationId")!;
    await withOwner((sql) => sql`
      update public.quotations q set assigned_user_id = m.user_id from public.tenant_memberships m
      where q.id = ${id} and m.tenant_id = q.tenant_id and m.role = 'sales_rep'`);
    const context = await browser.newContext({ viewport: page.viewportSize()! });
    const rep = await context.newPage();
    await signIn(rep, "sales", `/quotations?quotationId=${id}`);
    const seen = rep.getByRole("dialog").first();
    await expect(seen.getByTestId("line-tax")).toContainText("Changed by hand: Agreed rate");
    await expect(seen.getByLabel("Tax code")).toHaveCount(0);
    await seen.getByLabel("Qty", { exact: true }).fill("2");
    await expect(seen.getByTestId("line-tax")).toContainText("Tax GST5 · 4%");
    await seen.getByRole("button", { name: "Save draft" }).click();
    await expect(seen.getByText(/^Saved /).first()).toBeVisible({ timeout: 30_000 });
    await context.close();
    const [note] = await withOwner((sql) => sql`select kind, reason from public.document_tax_notes where quotation_id = ${id}`);
    expect(note).toEqual({ kind: "override", reason: "Agreed rate" });
  });

  test("POS shows code, rate and the warning", async ({ page }) => {
    const sku = `${tag}-POS`;
    await withOwner((sql) => sql`
      insert into public.products (tenant_id, sku, name, selling_price, tax_code) values (${TENANT_ONE}, ${sku}, 'Till widget', 100, 'OLDVAT')`);
    await addStock(sku);
    await signIn(page, "admin", "/pos");
    const code = `DT-${tag.slice(6)}`.slice(0, 20);
    const register = page.locator("form").filter({ has: page.getByRole("button", { name: "New register" }) });
    await register.getByLabel("Code", { exact: true }).fill(code);
    await register.getByLabel("Name", { exact: true }).fill("Tax till");
    await page.getByRole("button", { name: "New register" }).click();
    await expect(page.getByText("Register created.")).toBeVisible({ timeout: 30_000 });
    await page.getByLabel("Register", { exact: true }).selectOption({ label: `${code} — Tax till` });
    await page.getByRole("button", { name: "Open session" }).click();
    await expect(page.getByText(/^Session open ·/)).toBeVisible({ timeout: 30_000 });
    await page.getByLabel("SKU or barcode").fill(sku);
    await page.getByLabel("SKU or barcode").press("Enter");
    await expect(page.getByText("OLDVAT has no rate, so the default 18% is used.")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel("Tax code")).toHaveValue("");
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("pos-fallback.png"), fullPage: true });
    await page.getByRole("button", { name: "Checkout" }).click();
    await expect(page.getByTestId("pos-receipt")).toBeVisible({ timeout: 30_000 });
    const [n] = await withOwner((sql) => sql<{ n: number }[]>`
      select count(*)::int as n from public.document_tax_notes d join public.products p on p.id = d.product_id where p.sku = ${sku} and d.kind = 'fallback'`);
    expect(n!.n).toBe(1);
  });
});
