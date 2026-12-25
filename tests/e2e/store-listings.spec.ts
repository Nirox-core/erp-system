import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();

/** Loopback migration owner (scripts/local-env.mjs), only to set up products and stock. */
async function withOwner<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

test.describe.configure({ mode: "serial" });
test.describe("my stores and website stock", () => {
  let tag: string;
  let siteA: string;
  let siteB: string;
  const ids = new Map<string, string>();

  test.beforeAll(async ({}, info) => {
    tag = `E2ESL-${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    siteA = `Shop A ${tag}`;
    siteB = `Shop B ${tag}`;
    await withOwner(async (sql) => {
      for (const [label, parent] of [["TEE", null], ["TEE-RED", "TEE"], ["TEE-BLUE", "TEE"]] as const) {
        const [p] = await sql<{ id: string }[]>`
          insert into public.products (tenant_id, sku, name, selling_price, hsn_sac, brand, variant_of)
          values (${TENANT_ONE}, ${`${tag}-${label}`}, ${`Store ${label}`}, 100, '6109', 'Acme', ${parent ? ids.get(parent)! : null}) returning id`;
        ids.set(label, p!.id);
      }
      await sql`
        insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
        select ${TENANT_ONE}, w.id, ${ids.get("TEE-RED")!}, 'available', 6, 0, 'opening', ${`e2e-sl-${tag}`}
        from public.warehouses w where w.tenant_id = ${TENANT_ONE} order by w.created_at limit 1`;
    });
  });
  test.afterAll(async () => {
    // Keep the local app's pickers short; the orders stay readable.
    await withOwner((sql) => sql`update public.manual_stores set is_active = false, deleted_at = now() where tenant_id = ${TENANT_ONE} and name like ${`%${tag}`} and deleted_at is null`);
  });

  const channelsTab = async (page: Page, label: string) => {
    await page.goto(`/catalog?productId=${ids.get(label)}&tab=channels`);
    const drawer = page.getByRole("dialog").first();
    await drawer.getByRole("tab", { name: "Channels" }).click();
    return drawer;
  };
  const storeRow = (drawer: ReturnType<Page["getByRole"]>, name: string) => drawer.locator('li[data-testid^="store-manual-"]').filter({ hasText: name });
  const filterCatalog = async (page: Page, pick: () => Promise<unknown>) => {
    await page.goto(`/catalog?q=${encodeURIComponent(tag)}`);
    await pick();
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.waitForURL(/store=|listing=|stockAttention=/);
    await screenCheck(page);
  };
  const cell = (page: Page, label: string) => page.getByText(`${tag}-${label}`, { exact: true });

  test("scenario 3: add a store and tick one variant; the others stay unticked and filters match", async ({ page }) => {
    await signIn(page, "ops", "/integrations/stores");
    for (const [name, url] of [[siteA, "https://a.example/shop"], [siteB, ""]] as const) {
      await page.getByRole("button", { name: "Add store" }).click();
      const form = page.getByRole("dialog");
      await form.getByLabel("Store name").fill(name);
      if (url) {
        await form.getByLabel("Website link (optional)").fill("http://a.example");
        await form.getByRole("button", { name: "Save" }).click();
        await expect(form.getByText("Enter a full link that starts with https://")).toBeVisible();
      }
      await form.getByLabel("Website link (optional)").fill(url);
      await form.getByRole("button", { name: "Save" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByText(name, { exact: true })).toBeVisible();
    }
    await expect(page.getByRole("link", { name: "https://a.example/shop" }).first()).toHaveAttribute("rel", "noopener noreferrer");
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("my-stores.png") });

    let drawer = await channelsTab(page, "TEE-RED");
    await storeRow(drawer, siteA).getByLabel(`Listed on ${siteA}`).check();
    await storeRow(drawer, siteA).getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText(`${siteA} saved.`)).toBeVisible();
    await expect(storeRow(drawer, siteA).getByText("Not checked", { exact: true })).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Tick all 3 variants" })).toBeVisible();

    drawer = await channelsTab(page, "TEE-BLUE");
    await expect(storeRow(drawer, siteA).getByLabel(`Listed on ${siteA}`)).not.toBeChecked();
    await expect(storeRow(drawer, siteA).getByText("Not listed", { exact: true })).toBeVisible();

    await filterCatalog(page, async () => {
      await page.getByLabel("Store", { exact: true }).selectOption({ label: siteA });
      await page.getByLabel("Listing", { exact: true }).selectOption({ label: "Listed" });
    });
    await expect(cell(page, "TEE-RED").first()).toBeVisible();
    await expect(cell(page, "TEE-BLUE")).toHaveCount(0);
    await filterCatalog(page, () => page.getByLabel("Listing", { exact: true }).selectOption({ label: "Not listed anywhere" }));
    await expect(cell(page, "TEE-BLUE").first()).toBeVisible();
    await expect(cell(page, "TEE-RED")).toHaveCount(0);

    // Bulk tick: only the selected SKU.
    await page.getByRole("checkbox", { name: `Select ${tag}-TEE-BLUE` }).first().check();
    await page.getByLabel("Store to tick or untick").selectOption({ label: siteB });
    await screenCheck(page);
    await page.getByRole("button", { name: "Mark as listed" }).click();
    await expect(page.getByText("1 SKU changed.")).toBeVisible();
    const [n] = await withOwner((sql) => sql<{ n: number }[]>`
      select count(*)::int as n from public.store_listings l join public.manual_stores s on s.id = l.manual_store_id where s.name = ${siteB} and l.is_listed`);
    expect(n!.n).toBe(1);
  });

  test("scenario 4: 10 on the website with 6 available warns; adding stock clears it", async ({ page }) => {
    await signIn(page, "ops", "/catalog");
    const drawer = await channelsTab(page, "TEE-RED");
    const row = storeRow(drawer, siteA);
    await row.getByLabel("Quantity on website").fill("10");
    await row.getByLabel("Item link (optional)").fill("https://a.example/red");
    await row.getByRole("button", { name: "Save", exact: true }).click();
    await expect(row.getByText("Too many on website")).toBeVisible();
    await expect(row.getByRole("link", { name: "Open the item page" })).toHaveAttribute("rel", "noopener noreferrer");
    await expect(drawer.getByText(/This app cannot read or change those websites/)).toBeVisible();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("channels-tab.png") });

    await filterCatalog(page, () => page.getByLabel("Stock needs attention").check());
    await expect(cell(page, "TEE-RED").first()).toBeVisible();

    const again = await channelsTab(page, "TEE-RED");
    await again.getByRole("button", { name: "Add stock" }).click();
    const sheet = page.getByRole("dialog").last();
    await expect(sheet.getByLabel("Location")).toBeVisible();
    await sheet.locator("#adj-delta").fill("4");
    await sheet.locator("#adj-reason").fill("New delivery");
    await sheet.locator('button[type="submit"]').click();
    await expect(storeRow(again, siteA).getByText("OK", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(storeRow(again, siteA).getByText("Too many on website")).toHaveCount(0);
  });

  test("scenario 5: order from a store reserves stock, is filtered, and its number is unique per store", async ({ page }) => {
    await signIn(page, "admin", "/orders");
    const ref = `WEB-${tag}`;
    const submit = async (store: string) => {
      await page.goto("/orders?new=1");
      const form = page.getByRole("dialog");
      await form.getByLabel("Add SKU").fill(`${tag}-TEE-RED`);
      await form.getByLabel("Add SKU").press("Enter");
      await expect(form.getByTestId("line-tax")).toBeVisible({ timeout: 30_000 });
      // A quantity being retyped is not an error and must not move the form.
      const qty = form.getByLabel("Quantity", { exact: true }).first();
      await qty.fill("");
      await page.waitForTimeout(800);
      await expect(form.getByRole("alert")).toHaveCount(0);
      await qty.fill("1");
      await form.getByLabel("Sold on").selectOption({ label: store });
      await form.getByLabel("Customer name").fill(`Web buyer ${tag}`);
      await form.getByLabel("Place of supply").fill("27");
      await form.getByLabel("Confirm and reserve stock").check();
      const create = form.getByRole("button", { name: "Create order" });
      await create.click();
      await expect(form.getByText("Enter the website order number for this store.")).toBeVisible();
      await expect(form.getByLabel("Website order number")).toBeFocused();
      await form.getByLabel("Website order number").fill(ref);
      await screenCheck(page);
      await create.click();
      return form;
    };
    await submit(siteA);
    await page.waitForURL(/orderId=/, { timeout: 60_000 });
    const firstId = new URL(page.url()).searchParams.get("orderId")!;
    const detail = page.getByRole("dialog");
    await expect(detail.getByText(ref)).toBeVisible();
    await expect(detail.getByText("These stores now show more than you have. Update them on the website.")).toBeVisible();
    await expect(detail.getByText(`${siteA}: ${tag}-TEE-RED shows 10, 9 available`)).toBeVisible();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("order-detail.png") });

    const form = await submit(siteA);
    await expect(form.getByText(/This store already has that website order number/)).toBeVisible();
    // Create sits at the end of a long form: the message must be on screen, not only in the page.
    await expect(form.getByText(/This store already has that website order number/)).toBeInViewport();
    await expect(form.getByRole("link", { name: /^Open order / })).toHaveAttribute("href", `/orders?orderId=${firstId}`);
    await page.screenshot({ path: test.info().outputPath("order-duplicate.png") });
    await submit(siteB);
    await page.waitForURL(/orderId=/, { timeout: 60_000 });

    await page.goto(`/orders?q=${encodeURIComponent(ref)}`);
    await page.getByLabel("Sold on", { exact: true }).selectOption({ label: siteA });
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.waitForURL(/store=/);
    await expect(page.getByRole("heading", { name: "Sales by store" })).toBeVisible();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("orders-list.png"), fullPage: true });
    await expect(page.getByRole("link", { name: "Export CSV" })).toHaveAttribute("href", /store=/);
    const [s] = await withOwner((sql) => sql<{ n: number; reserved: number }[]>`
      select (select count(*)::int from public.orders where store_order_ref = ${ref}) as n,
             (select sum(reserved)::int from public.stock_balances where product_id = ${ids.get("TEE-RED")!}) as reserved`);
    expect(s).toEqual({ n: 2, reserved: 2 });
  });

  test("publish wizard shows stock, what is kept back and what will be sent", async ({ page }) => {
    await signIn(page, "ops", `/integrations/listings?wizard=1&productId=${ids.get("TEE-RED")}`);
    const wizard = page.getByRole("dialog");
    await wizard.getByRole("button", { name: /Next|Continue/ }).first().click();
    await wizard.getByRole("checkbox").first().check();
    await wizard.getByRole("button", { name: /Next|Continue/ }).first().click();
    const panel = wizard.getByTestId("publish-stock").first();
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Available", { exact: true })).toBeVisible();
    await expect(panel.getByText("Will send", { exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Add stock" })).toBeVisible();
    await screenCheck(page);
    await page.screenshot({ path: test.info().outputPath("wizard.png") });
  });
});
