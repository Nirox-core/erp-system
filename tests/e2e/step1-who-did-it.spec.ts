import type { Locator, Page } from "@playwright/test";
import postgres from "postgres";

import { expect, expectNoHorizontalOverflow, screenCheck, signIn, test, waitForNetworkQuiet } from "./fixtures";

/**
 * Step 1: who did it. Names and old -> new in History and the action log, stock adjustments in the product drawer, and what each
 * role may see of them.
 */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
const COST = /41\.37|62\.19|cost price|purchase price|extra cost|margin/i;

async function withOwner<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

test.describe.configure({ mode: "serial", timeout: 180_000 });

let sku = "";
let productId = "";
let comboId = "";
test.beforeAll(({}, info) => {
  sku = `STEP1-${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
});

const drawerOf = (page: Page) => page.getByRole("dialog").first();
const section = (page: Page, name: "Stock adjustments" | "All stock movements" = "Stock adjustments") => drawerOf(page).getByRole("region", { name });
/** The table on a desktop, the cards on a phone: only one of them is on screen. */
const rows = (list: Locator) => list.locator("tbody tr:visible, li:visible");
const historyRow = (page: Page, text: RegExp) => drawerOf(page).getByRole("region", { name: "Change history" }).getByRole("listitem").filter({ hasText: text });
const change = (list: Locator, key: string) => list.locator(`[data-change='${key}'] dd`);

async function openTab(page: Page, tab: "Inventory" | "History", id = productId) {
  await page.goto(`/catalog?productId=${id}`);
  await waitForNetworkQuiet(page);
  await drawerOf(page).getByRole("tab", { name: tab }).click();
}

async function adjust(page: Page, quantity: string, reason: string, movement?: string) {
  await drawerOf(page).getByRole("button", { name: /^Adjust / }).first().click();
  const sheet = page.getByRole("dialog").last();
  if (movement) await sheet.getByLabel("Movement").selectOption(movement);
  await sheet.getByLabel("Quantity change").fill(quantity);
  await sheet.getByLabel("Reason").fill(reason);
  await sheet.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1, { timeout: 30_000 });
}

/** Nothing inside the drawer is wider than the drawer (the page itself cannot show this). */
async function expectDrawerFits(page: Page) {
  const wide = await page.locator("#pd-panel").evaluate((el) => [el.scrollWidth, el.clientWidth]);
  expect(wide[0]).toBeLessThanOrEqual(wide[1]!);
  await expectNoHorizontalOverflow(page);
}

async function shots(page: Page, name: string, path: (file: string) => string) {
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
    await page.waitForTimeout(500); // colour transitions
    await page.locator("#pd-panel section").last().evaluate((el) => el.scrollIntoView({ block: "start" }));
    await expectDrawerFits(page);
    await page.screenshot({ path: path(`${name}-${theme}.png`) });
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
}

test("adjustments list: name, place, change, balance and reason; all movements; load more", async ({ page }, info) => {
  await signIn(page, "admin", "/catalog?new=1");
  const drawer = drawerOf(page);
  await drawer.getByLabel("Master SKU").fill(sku);
  await drawer.getByLabel("Product name").fill("Step 1 widget");
  await drawer.getByLabel("Purchase price", { exact: true }).fill("41.37");
  await drawer.getByLabel("Selling price").fill("100");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(/productId=/, { timeout: 30_000 });
  productId = new URL(page.url()).searchParams.get("productId")!;
  await waitForNetworkQuiet(page);

  await drawer.getByRole("tab", { name: "Inventory" }).click();
  await expect(section(page).getByText("No adjustments yet.")).toBeVisible();
  await adjust(page, "50", "first stock", "opening");
  await adjust(page, "5", "found in a box");

  const list = rows(section(page));
  await expect(list).toHaveCount(1);
  for (const text of ["Founder Admin", "Available", "+5", "55", "found in a box"]) await expect(list.first()).toContainText(text);
  const [place] = await withOwner((sql) => sql<{ code: string }[]>`
    select w.code from public.stock_ledger l join public.warehouses w on w.id = l.warehouse_id where l.product_id = ${productId} limit 1`);
  await expect(list.first()).toContainText(place!.code);
  await expect(section(page)).not.toContainText("@");
  await adjust(page, "-2", "broken");
  await expect(list).toHaveCount(2);
  await expect(list.first()).toContainText("-2");
  await expect(list.first()).toContainText("53");
  await shots(page, "adjustments", (f) => info.outputPath(f));

  const toggle = drawer.getByRole("switch", { name: "All movements" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  const all = rows(section(page, "All stock movements"));
  await expect(all).toHaveCount(3);
  await expect(all.last()).toContainText("Opening balance");
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await shots(page, "all-movements", (f) => info.outputPath(f));

  // 25 more by a job without a person: 27 adjustments make two pages.
  await withOwner((sql) => sql`
    insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, reason, idempotency_key)
    select l.tenant_id, l.warehouse_id, l.product_id, 'available', 1, 0, 'adjustment', 'job ' || g, ${`e2e-${sku}-`} || g
    from (select * from public.stock_ledger where product_id = ${productId} limit 1) l, generate_series(1, 25) g`);
  await openTab(page, "Inventory");
  await expect(list).toHaveCount(20);
  await expect(list.first()).toContainText("System");
  await drawer.getByRole("button", { name: "Load more" }).click();
  await expect(list).toHaveCount(27);
  await expect(list.last()).toContainText("found in a box");
  await expect(drawer.getByRole("button", { name: "Load more" })).toHaveCount(0);
  await screenCheck(page);
});

test("History and the action log: the name and old -> new", async ({ page }, info) => {
  await signIn(page, "admin", `/catalog?productId=${productId}`);
  const drawer = drawerOf(page);
  await waitForNetworkQuiet(page);
  await drawer.getByLabel("Selling price").fill("120");
  await drawer.getByLabel("Purchase price", { exact: true }).fill("62.19");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(page.locator("[data-toast-item='success']").first()).toBeVisible({ timeout: 30_000 });
  await openTab(page, "History");

  const updated = historyRow(page, /Product updated/);
  await expect(updated).toContainText("Founder Admin (admin@founder.test)");
  await expect(change(updated, "selling_price")).toHaveText(/100.*120/);
  await expect(change(updated, "cost_price")).toHaveText(/41\.37.*62\.19/);
  await historyRow(page, /Product created/).getByText(/^Show \d+ fields$/).click();
  await expect(change(historyRow(page, /Product created/), "name")).toHaveText("Step 1 widget");
  await shots(page, "history", (f) => info.outputPath(f));

  await page.goto(`/settings/audit-log?entityId=${productId}&action=catalog.product_updated`);
  await waitForNetworkQuiet(page);
  await expect(page.getByRole("columnheader", { name: "Person" })).toBeVisible();
  await expect(page.getByRole("row").nth(1)).toContainText("Founder Admin");
  await page.getByRole("button", { name: "View" }).first().click();
  const entry = page.getByRole("dialog");
  await expect(entry).toContainText("Founder Admin (admin@founder.test)");
  await expect(change(entry, "selling_price")).toHaveText(/100.*120/);
  await expect(entry).not.toContainText(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  await screenCheck(page);
  await page.screenshot({ path: info.outputPath("action-log.png") });
  await entry.getByRole("link", { name: "Show only this person" }).click();
  await expect(page).toHaveURL(/actor=/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await screenCheck(page);
});

test("a combo has links to its items instead of a list", async ({ page }, info) => {
  comboId = await withOwner(async (sql) => {
    const [combo] = await sql<{ id: string }[]>`
      insert into public.products (tenant_id, sku, name, selling_price, is_bundle, track_inventory) values (${TENANT_ONE}, ${`${sku}-C`}, 'Step 1 combo', 300, true, false) returning id`;
    await sql`insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) values (${TENANT_ONE}, ${combo!.id}, ${productId}, 2)`;
    return combo!.id;
  });
  await signIn(page, "admin");
  await openTab(page, "Inventory", comboId);
  const drawer = drawerOf(page);
  await expect(section(page)).toContainText("A product holds no stock of its own");
  await expect(drawer.getByRole("switch")).toHaveCount(0);
  await shots(page, "combo", (f) => info.outputPath(f));
  await section(page).getByRole("link", { name: new RegExp(sku) }).click();
  await expect(page).toHaveURL(new RegExp(`productId=${productId}`));
  await expect(drawer.getByRole("heading", { name: sku, exact: true })).toBeVisible();
  await drawer.getByRole("tab", { name: "Inventory" }).click();
  await expect(rows(section(page))).toHaveCount(20);
});

test("warehouse staff see names, never addresses, costs or order money", async ({ page }) => {
  await signIn(page, "warehouse");
  await openTab(page, "Inventory");
  await expect(rows(section(page))).toHaveCount(20);
  await drawerOf(page).getByRole("button", { name: "Load more" }).click();
  await expect(rows(section(page)).last()).toContainText("Founder Admin");
  await expect(drawerOf(page)).not.toContainText("@");

  await openTab(page, "History");
  const updated = historyRow(page, /Product updated/);
  await expect(updated).toContainText("Founder Admin");
  await expect(change(updated, "selling_price")).toHaveText(/100.*120/);
  await expect(change(updated, "cost_price")).toHaveCount(0);
  await historyRow(page, /Product created/).getByText(/^Show \d+ fields$/).click();
  await expect(drawerOf(page)).not.toContainText("@");
  await expect(drawerOf(page)).not.toContainText(COST);
  // Nor in what the server sent to the browser.
  const html = await (await page.request.get(`/catalog?productId=${productId}`)).text();
  expect(html).not.toContain("admin@founder.test");
  expect(html).not.toMatch(/(?<!\d:)(41\.37|62\.19)/);
  await screenCheck(page);
});

for (const role of ["sales", "viewer"] as const) {
  test(`${role} does not see the adjustments`, async ({ page }) => {
    await signIn(page, role);
    for (const id of [productId, comboId]) {
      await openTab(page, "Inventory", id);
      await expect(drawerOf(page).getByText(/^Totals/)).toBeVisible();
      await expect(section(page)).toHaveCount(0);
      await expect(drawerOf(page).getByRole("switch")).toHaveCount(0);
    }
    await expect(drawerOf(page)).not.toContainText("Founder Admin");
    await openTab(page, "History");
    await expect(drawerOf(page).getByText("History is not available for this role.")).toBeVisible();
    await screenCheck(page);
  });
}

test("the other drawers show the name and the changes too", async ({ page }, info) => {
  const last = (type: string, action: string, table: string) =>
    withOwner(async (sql) => (await sql<{ entity_id: string }[]>`
      select a.entity_id from public.audit_logs a where a.tenant_id = ${TENANT_ONE} and a.entity_type = ${type} and a.action like ${action} and a.new_values <> '{}'
        and a.entity_id in (select e.id::text from ${sql(`public.${table}`)} e where to_jsonb(e)->>'deleted_at' is null)
      order by a.created_at desc limit 1`)[0]?.entity_id);
  const targets = [
    ["order", "order.%", "/orders?orderId=", "orders"],
    ["quotation", "quote.%", "/quotations?quotationId=", "quotations"],
    ["supplier", "supplier.%", "/procurement/suppliers?supplierId=", "suppliers"],
    ["b2b_account", "%", "/b2b?accountId=", "b2b_accounts"],
    ["shipment", "shipment.%", "/logistics?shipmentId=", "shipments"],
  ] as const;
  await signIn(page, "admin");
  for (const [type, action, path, table] of targets) {
    const id = await last(type, action, table);
    if (!id) {
      info.annotations.push({ type: "no data", description: type });
      continue;
    }
    await test.step(type, async () => {
      await page.goto(path + id);
      await waitForNetworkQuiet(page);
      const history = page.getByRole("region", { name: "Change history" });
      const tab = drawerOf(page).getByRole("tab", { name: "History" }).or(drawerOf(page).getByRole("button", { name: "History", exact: true }));
      if (!(await history.isVisible()) && (await tab.count())) await tab.first().click();
      await history.scrollIntoViewIfNeeded();
      await expect(history.getByRole("listitem").first()).toBeVisible();
      await expect(history.locator("[data-change]").first()).toBeAttached();
      await expect(history.getByRole("listitem").first()).toContainText(/ · /);
      await screenCheck(page);
      await page.screenshot({ path: info.outputPath(`${type}.png`) });
    });
  }
});
