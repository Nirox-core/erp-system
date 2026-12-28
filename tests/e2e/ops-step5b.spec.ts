import type { Page } from "@playwright/test";
import postgres from "postgres";

import { chip, closeSearchPanel, expect, openSearchPanel, pickFilter, screenCheck, searchPanel, signIn, test, waitForNetworkQuiet } from "./fixtures";

/**
 * Step 5B: one search line above every list. Filters, custom filters, groups, favourites, column sorting, rows per page,
 * keyboard, scanner and phone.
 */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
let tag = "";

async function db<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}
const isPhone = () => test.info().project.name.startsWith("mobile");
const box = (page: Page) => page.getByRole("search").getByRole("textbox").first();
const order = (page: Page, n: number) => page.locator("tbody").getByRole("button", { name: `${tag}-${n}`, exact: true });
/** Exactly these of the six orders are on screen. */
async function seen(page: Page, ...numbers: number[]) {
  for (let n = 1; n <= ORDERS.length; n += 1) await expect(order(page, n), `order ${n}`).toHaveCount(numbers.includes(n) ? 1 : 0);
}
const group = (page: Page, name: string | RegExp, level = 1) => page.locator(`tr[data-group="${level}"]`).getByRole("button", { name });
const head = (page: Page, name: string) => page.getByRole("columnheader", { name, exact: true });
/** On a phone each part of the panel is a tab. */
async function part(page: Page, name: "Filters" | "Group by" | "Favourites") {
  const panel = await openSearchPanel(page);
  if (isPhone()) await panel.getByRole("tab", { name }).click();
  return panel.getByRole("region", { name });
}

const ORDERS: [status: string, channel: string, customer: string | null, total: number, placed: string][] = [
  ["pending", "amazon", "Asha", 100, "2026-01-05T10:00:00Z"],
  ["pending", "manual", "Bela", 200, "2026-01-20T10:00:00Z"],
  ["confirmed", "amazon", "Bela", 300, "2026-02-01T10:00:00Z"],
  ["confirmed", "shopify", null, 400, "2026-02-10T10:00:00Z"],
  ["cancelled", "amazon", "Chand", 500, "2026-02-11T10:00:00Z"],
  ["confirmed", "manual", "Asha", 600, "2026-03-01T10:00:00Z"],
];
const cleanFavourites = () => db((sql) => sql`delete from public.saved_searches where tenant_id = ${TENANT_ONE} and name like 'S5B%'`);

test.beforeAll(async ({}, info) => {
  tag = `S5B${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
  await cleanFavourites();
  await db(async (sql) => {
    const [wh] = await sql<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at, id limit 1`;
    for (const [i, [status, channel, customer, total, placed]] of ORDERS.entries()) {
      await sql`insert into public.orders (tenant_id, order_number, channel, currency, status, customer_name, subtotal, grand_total, placed_at, warehouse_id, notes)
        values (${TENANT_ONE}, ${`${tag}-${i + 1}`}, ${channel}, 'INR', ${status}, ${customer}, ${total}, ${total}, ${placed}, ${wh!.id}, ${tag})`;
    }
    for (const [i, [category, brand, price, stock]] of ([["Shoes, Kids", "Zed", 300, 5], ["Shoes, Kids", "Acme", 100, 50], ["Bags", "Acme", 200, 20], [null, null, 400, 0]] as const).entries()) {
      const [p] = await sql<{ id: string }[]>`insert into public.products (tenant_id, sku, name, category, brand, purchase_cost, cost_price, selling_price)
        values (${TENANT_ONE}, ${`${tag}-P${i + 1}`}, ${`${tag} item ${i + 1}`}, ${category}, ${brand}, 40, 40, ${price}) returning id`;
      await sql`insert into public.stock_balances (tenant_id, warehouse_id, product_id, available) values (${TENANT_ONE}, ${wh!.id}, ${p!.id}, ${stock})
        on conflict (tenant_id, warehouse_id, product_id) do update set available = excluded.available`;
    }
  });
});
test.afterAll(async () => {
  await cleanFavourites();
  await db(async (sql) => {
    const mine = sql`(select id from public.products where tenant_id = ${TENANT_ONE} and sku like ${`${tag}%`})`;
    await sql`delete from public.orders where tenant_id = ${TENANT_ONE} and order_number like ${`${tag}%`}`;
    await sql`delete from public.stock_alerts where tenant_id = ${TENANT_ONE} and product_id in ${mine}`;
    await sql`delete from public.stock_balances where tenant_id = ${TENANT_ONE} and product_id in ${mine}`;
    await sql`delete from public.products where tenant_id = ${TENANT_ONE} and sku like ${`${tag}%`}`;
  });
});

test("orders: filters apply at once as chips, the list stays where it is", async ({ page }) => {
  await signIn(page, "admin", `/orders?q=${tag}`);
  await seen(page, 1, 2, 3, 4, 5, 6);
  await expect(page.getByRole("button", { name: /^Apply/ })).toHaveCount(0);
  const table = page.locator("table").first();
  const before = (await table.boundingBox())!.y;

  await pickFilter(page, "Status", "Pending");
  await pickFilter(page, "Status", "Confirmed");
  await pickFilter(page, "Channel", "Amazon");
  await expect(page).toHaveURL(/status=pending%2Cconfirmed/);
  await expect(page).toHaveURL(/channel=amazon/);
  // On a phone the panel covers the list, which is then out of reach.
  if (!isPhone()) await seen(page, 1, 3);
  expect((await table.boundingBox())!.y, "the panel lies over the list").toBeCloseTo(before, 0);
  await screenCheck(page);
  await closeSearchPanel(page);
  await seen(page, 1, 3);
  await expect(chip(page, "Status: Pending or Confirmed")).toBeVisible();
  expect((await table.boundingBox())!.y, "chips do not push the list down").toBeCloseTo(before, 0);
  await screenCheck(page);
  await expect(page.getByRole("link", { name: "Export CSV" })).toHaveAttribute("href", /status=pending%2Cconfirmed.*channel=amazon|channel=amazon.*status=pending%2Cconfirmed/);

  await chip(page, "Channel: Amazon").click();
  await seen(page, 1, 2, 3, 4, 6);

  const filters = await part(page, "Filters");
  await filters.getByRole("button", { name: "Add custom filter" }).click();
  const form = filters.getByRole("form", { name: "Add custom filter" });
  await form.getByLabel("Field").selectOption({ label: "Total" });
  await form.getByLabel("Condition").selectOption({ label: "is at least" });
  await form.getByLabel("Value").fill("abc");
  await form.getByRole("button", { name: "Add filter" }).click();
  await expect(form.getByText("Enter a value that fits the field.")).toBeVisible();
  await form.getByLabel("Value").fill("300");
  await screenCheck(page);
  await form.getByRole("button", { name: "Add filter" }).click();
  await closeSearchPanel(page);
  await seen(page, 3, 4, 6);
  await expect(chip(page, "Total is at least 300")).toBeVisible();
  await page.reload();
  await seen(page, 3, 4, 6);

  await page.goBack();
  await seen(page, 1, 2, 3, 4, 6);
  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(page.getByRole("group", { name: "Active filters" })).toHaveCount(0);
  await expect(box(page)).toHaveValue("");
});

test("orders: groups open their rows, one and two levels, with counts and amounts", async ({ page }) => {
  await signIn(page, "admin", `/orders?q=${tag}`);
  await (await part(page, "Group by")).getByRole("checkbox", { name: "Channel" }).click();
  await closeSearchPanel(page);
  await expect(page).toHaveURL(/groupBy=channel/);
  await expect(group(page, /^Amazon 3 records ₹900\.00$/)).toHaveAttribute("aria-expanded", "false");
  await expect(group(page, /^Shopify 1 record ₹400\.00$/)).toBeVisible();
  await seen(page);
  await group(page, /^Amazon/).click();
  await seen(page, 1, 3, 5);
  await screenCheck(page);
  await group(page, /^Amazon/).click();
  await seen(page);

  const groups = await part(page, "Group by");
  await groups.getByRole("checkbox", { name: "Channel" }).click();
  await groups.getByRole("checkbox", { name: "Customer" }).click();
  await groups.getByRole("checkbox", { name: "Order date: by month" }).click();
  await expect(groups.getByText("Up to 2 levels. Remove one to choose another.")).toBeVisible();
  await expect(groups.getByRole("checkbox", { name: "Status" })).toBeDisabled();
  await closeSearchPanel(page);
  await expect(page).toHaveURL(/groupBy=customer%2CorderDate%3Amonth/);
  await group(page, /^None 1 record/).click();
  await group(page, /^February 2026 1 record ₹400\.00/, 2).click();
  await seen(page, 4);
  await group(page, /^Asha 2 records ₹700\.00/).click();
  await group(page, /^January 2026/, 2).click();
  await seen(page, 1, 4);
  await screenCheck(page);

  // An opened row behaves like any other: its order opens and closing it comes back to the groups.
  await order(page, 4).click();
  await expect(page).toHaveURL(/orderId=/);
  await expect(page.getByRole("dialog").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).not.toHaveURL(/orderId=/);
  await seen(page, 1, 4);
});

test("orders: the column headers sort, rows per page is at the bottom", async ({ page }) => {
  await signIn(page, "admin", `/orders?q=${tag}&pageSize=25`);
  const first = page.locator("tbody tr").first();
  await head(page, "Total").getByRole("button").click();
  await expect(head(page, "Total")).toHaveAttribute("aria-sort", "ascending");
  await expect(first).toContainText(`${tag}-1`);
  await head(page, "Total").getByRole("button").focus();
  await page.keyboard.press("Enter");
  await expect(head(page, "Total")).toHaveAttribute("aria-sort", "descending");
  await expect(first).toContainText(`${tag}-6`);
  await expect(page).toHaveURL(/sort=total/);
  await expect(page).toHaveURL(/dir=desc/);
  const pager = page.getByRole("navigation", { name: "Pages of the list" });
  await expect(pager.getByText("1–6 of 6")).toBeVisible();
  expect((await pager.boundingBox())!.y).toBeGreaterThan((await page.locator("table").first().boundingBox())!.y);
  await pager.getByLabel("Rows per page").selectOption("50");
  await expect(page).toHaveURL(/pageSize=50/);
  await expect(page).toHaveURL(/sort=total/);
});

test("orders: a private default favourite opens the list, survives a reload and stays private", async ({ page, browser }) => {
  await signIn(page, "admin", `/orders?q=${tag}&status=confirmed`);
  await seen(page, 3, 4, 6);
  await (await part(page, "Favourites")).getByRole("button", { name: "Save current search" }).click();
  const dialog = page.getByRole("dialog", { name: "Save this search" });
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Name").fill(`${tag} mine`);
  await dialog.getByLabel("Use as default").check();
  await expect(dialog.getByLabel("Share with team")).not.toBeChecked();
  await screenCheck(page);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();

  await page.goto("/orders");
  await expect(chip(page, "Status: Confirmed")).toBeVisible();
  await seen(page, 3, 4, 6);
  await page.reload();
  await seen(page, 3, 4, 6);
  await expect((await part(page, "Favourites")).getByRole("button", { name: new RegExp(`^${tag} mine`) })).toHaveAttribute("aria-pressed", "true");
  await screenCheck(page);
  await closeSearchPanel(page);

  // A link that asks for something wins, and "Clear all" does not bring the favourite back.
  await page.goto(`/orders?q=${tag}&status=pending`);
  await seen(page, 1, 2);
  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(page.getByRole("group", { name: "Active filters" })).toHaveCount(0);
  await waitForNetworkQuiet(page);
  await page.reload();
  await expect(page.getByRole("group", { name: "Active filters" })).toHaveCount(0);

  const context = await browser.newContext({ viewport: page.viewportSize()!, baseURL: test.info().project.use.baseURL });
  const other = await context.newPage();
  await signIn(other, "ops", "/orders");
  const list = await part(other, "Favourites");
  await expect(list.getByRole("button", { name: "Save current search" })).toBeVisible();
  await expect(list.locator("[aria-busy='false']")).toBeVisible();
  await expect(list.getByText(`${tag} mine`)).toHaveCount(0);
  await context.close();

  const mine = await part(page, "Favourites");
  await mine.getByRole("button", { name: `Stop opening the list with “${tag} mine”` }).click();
  await expect(page.getByText("This list opens without a favourite.")).toBeVisible();
  await mine.getByRole("button", { name: `Delete “${tag} mine”` }).click();
  await expect(mine.getByText(`${tag} mine`)).toHaveCount(0);
});

test("a shared favourite reaches the team; one with cost is shown but not opened without the permission", async ({ page, browser }) => {
  await signIn(page, "ops", `/catalog?q=${tag}&rule=purchaseCost:gte:40`);
  await expect(chip(page, "Purchase cost is at least 40")).toBeVisible();
  await (await part(page, "Favourites")).getByRole("button", { name: "Save current search" }).click();
  const dialog = page.getByRole("dialog", { name: "Save this search" });
  await dialog.getByLabel("Name").fill(`${tag} costly`);
  await dialog.getByLabel("Share with team").check();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();

  const context = await browser.newContext({ viewport: page.viewportSize()!, baseURL: test.info().project.use.baseURL });
  const other = await context.newPage();
  await signIn(other, "warehouse", `/catalog?q=${tag}`);
  const list = await part(other, "Favourites");
  await expect(list.getByRole("button", { name: new RegExp(`^${tag} costly`) })).toBeDisabled();
  await expect(list.getByText("Uses a field your role can't see.")).toBeVisible();
  await expect(list.getByRole("button", { name: `Delete “${tag} costly”` })).toHaveCount(0);
  await list.getByRole("button", { name: "Save current search" }).click();
  await expect(other.getByRole("dialog", { name: "Save this search" }).getByLabel("Share with team")).toHaveCount(0);
  await context.close();

  const mine = await part(page, "Favourites");
  await mine.getByRole("button", { name: `Delete “${tag} costly”` }).click();
  await expect(mine.getByText(`Delete “${tag} costly” for the whole team?`)).toBeVisible();
  await mine.getByRole("button", { name: "Delete for everyone" }).click();
  await expect(mine.getByText(`${tag} costly`)).toHaveCount(0);
});

test("links from before keep working", async ({ page }) => {
  await signIn(page, "admin", `/orders?status=confirmed&q=${tag}`);
  await expect(chip(page, "Status: Confirmed")).toBeVisible();
  await seen(page, 3, 4, 6);
  await page.goto(`/catalog?tax=none&q=${tag}`);
  await expect(chip(page, "Tax code: No code")).toBeVisible();
  await expect(page.locator("tbody").getByText(`${tag}-P1`, { exact: true })).toBeVisible();
  for (const [url, name] of [
    ["/invoices?status=issued", "Status: Issued"],
    ["/quotations?status=draft", "Status: Draft"],
    ["/procurement?status=draft", "Status: Draft"],
    ["/crm?tag=wholesale_tier_a", "Tag: Wholesale Tier A"],
  ] as const) {
    await page.goto(url);
    await expect(chip(page, name), url).toBeVisible();
  }
});

test("scanning a code searches without opening the panel", async ({ page }) => {
  await signIn(page, "admin", "/orders?status=pending,confirmed,cancelled");
  await box(page).focus();
  await page.keyboard.type(`${tag}-2`, { delay: 5 });
  await page.keyboard.press("Enter");
  await seen(page, 2);
  await expect(searchPanel(page)).toBeHidden();
  // The next scan replaces the last one.
  await page.keyboard.type(`${tag}-5`, { delay: 5 });
  await page.keyboard.press("Enter");
  await seen(page, 5);
  await expect(box(page)).toHaveValue(`${tag}-5`);
  // Typing without Enter searches too.
  await box(page).fill(`${tag}-3`);
  await seen(page, 3);
  await expect(searchPanel(page)).toBeHidden();
});

test("keyboard only: open, tick, change column, leave, remove a chip", async ({ page }) => {
  test.skip(isPhone(), "a phone has no arrow keys");
  await signIn(page, "admin", `/orders?q=${tag}`);
  const focused = page.locator(":focus");
  await box(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(searchPanel(page)).toBeVisible();
  await expect(focused).toHaveAccessibleName("Not cancelled");
  await page.keyboard.press("Enter");
  await seen(page, 1, 2, 3, 4, 6);
  await expect(focused).toHaveAccessibleName("Not cancelled");
  await page.keyboard.press("ArrowRight");
  await expect(focused).toHaveAccessibleName("Status");
  await page.keyboard.press("Space");
  await expect(group(page, /^Confirmed 3 records/)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(focused).toHaveAccessibleName("Channel");
  await page.keyboard.press("Escape");
  await expect(searchPanel(page)).toBeHidden();
  await expect(box(page)).toBeFocused();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowLeft");
  await expect(focused).toHaveAccessibleName("Remove Grouped by Status");
  await page.keyboard.press("Delete");
  await expect(focused).toHaveAccessibleName("Remove Not cancelled");
  await page.keyboard.press("Enter");
  await seen(page, 1, 2, 3, 4, 5, 6);
  await expect(box(page)).toBeFocused();
  await page.getByRole("button", { name: "Filters, grouping and favourites" }).press("Enter");
  await expect(searchPanel(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Filters, grouping and favourites" })).toBeFocused();
});

test("phone: the panel fills the screen, with three tabs and targets of 44 px", async ({ page }) => {
  test.skip(!isPhone(), "phone only");
  await signIn(page, "admin", `/orders?q=${tag}`);
  const panel = await openSearchPanel(page);
  await expect.poll(async () => (await panel.boundingBox())!.y).toBe(0);
  const size = (await panel.boundingBox())!;
  expect([size.width, size.height]).toEqual([390, 844]);
  for (const name of ["Filters", "Group by", "Favourites"] as const) {
    await panel.getByRole("tab", { name }).click();
    await expect(panel.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
    if (name === "Filters") await panel.getByRole("button", { name: "Add custom filter" }).click();
    await waitForNetworkQuiet(page);
    const small = await panel.locator("button:visible, input:visible, select:visible").evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().height < 44).map((el) => `${el.outerHTML.slice(0, 120)} ${el.getBoundingClientRect().height}`));
    // The sheet's own close button is shared by every sheet.
    expect(small.filter((html) => !/Close/.test(html))).toEqual([]);
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenCheck(page);
  }
  await panel.getByRole("button", { name: "Show results" }).click();
  await expect(panel).toBeHidden();
});

test("warehouse staff: no amounts to filter by, none in group headers, and a link with one is refused", async ({ page }) => {
  await signIn(page, "warehouse", `/orders?q=${tag}`);
  const filters = await part(page, "Filters");
  await filters.getByRole("button", { name: "Add custom filter" }).click();
  await expect(filters.getByLabel("Field").locator("option", { hasText: "Customer" })).toHaveCount(1);
  await expect(filters.getByLabel("Field").locator("option", { hasText: "Total" })).toHaveCount(0);
  await (await part(page, "Group by")).getByRole("checkbox", { name: "Channel" }).click();
  await closeSearchPanel(page);
  await expect(group(page, /^Amazon 3 records$/)).toBeVisible();
  await group(page, /^Amazon/).click();
  await seen(page, 1, 3, 5);
  await expect(page.locator("table").first()).not.toContainText("₹");
  await screenCheck(page);
  await page.goto("/orders?sort=total");
  await expect(page.getByText("This link uses a field your role can't see.")).toBeVisible();
  await page.goto(`/catalog?q=${tag}`);
  const items = await part(page, "Filters");
  await items.getByRole("button", { name: "Add custom filter" }).click();
  await expect(items.getByLabel("Field").locator("option", { hasText: /cost|margin/i })).toHaveCount(0);
});

test("catalog: items and Products filter, group and sort", async ({ page }) => {
  await signIn(page, "admin", `/catalog?q=${tag}`);
  const row = (n: number) => page.locator("tbody").getByText(`${tag}-P${n}`, { exact: true });
  await expect(row(4)).toBeVisible();
  await pickFilter(page, "Category", "Shoes, Kids");
  await pickFilter(page, "Category", "Bags");
  await pickFilter(page, "Brand", "Acme");
  await closeSearchPanel(page);
  await expect(row(1)).toHaveCount(0);
  await expect(row(2)).toBeVisible();
  await expect(row(3)).toBeVisible();
  await expect(page.getByRole("link", { name: "Export CSV" })).toHaveAttribute("href", /category=.*brand=Acme|brand=Acme.*category=/);
  await head(page, "Sell price").getByRole("button").click();
  await expect(page.locator("tbody tr").first()).toContainText(`${tag}-P2`);
  await head(page, "Sell price").getByRole("button").click();
  await expect(page.locator("tbody tr").first()).toContainText(`${tag}-P3`);
  await screenCheck(page);
  await page.getByRole("button", { name: "Clear all" }).click();
  await box(page).fill(tag);
  await expect(row(4)).toBeVisible();
  await (await part(page, "Group by")).getByRole("checkbox", { name: "Category" }).click();
  await closeSearchPanel(page);
  await group(page, /^Shoes, Kids 2 records/).click();
  await expect(row(1)).toBeVisible();
  await group(page, /^None 1 record/).click();
  await expect(row(4)).toBeVisible();
  await screenCheck(page);
  await page.goto("/catalog?section=products");
  await (await part(page, "Group by")).getByRole("checkbox", { name: "Category" }).click();
  await closeSearchPanel(page);
  await expect(page).toHaveURL(/section=products.*groupBy=category|groupBy=category.*section=products/);
  await expect(page.locator("tr[data-group]").first()).toBeVisible();
  await screenCheck(page);
});

test("grouped: a closed group lends no rows to Select all", async ({ page }) => {
  await signIn(page, "admin", `/catalog?section=items&q=${tag}&groupBy=category,brand`);
  const row = (n: number) => page.locator("tbody").getByText(`${tag}-P${n}`, { exact: true });
  await group(page, /^Bags/).click();
  await group(page, /^Acme/, 2).click();
  await expect(row(3)).toBeVisible();
  await group(page, /^Bags/).click();
  await expect(row(3)).toHaveCount(0);
  await group(page, /^Shoes, Kids/).click();
  await group(page, /^Zed/, 2).click();
  await expect(row(1)).toBeVisible();
  await page.getByRole("checkbox", { name: "Select all rows on this page" }).check();
  await expect(page.getByText(/^1 selected/)).toBeVisible();
  await group(page, /^Bags/).click();
  await expect(group(page, /^Acme 1 record/, 2).first()).toHaveAttribute("aria-expanded", "false");
});

test("a click before the list has answered keeps what was just chosen", async ({ page }) => {
  await signIn(page, "admin", `/orders?q=${tag}`);
  await seen(page, 1, 2, 3, 4, 5, 6);
  await page.route(/\/orders\?.*_rsc=/, async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.continue();
  });
  await box(page).fill(`${tag}-2`);
  await order(page, 5).click();
  await expect(page).toHaveURL(/orderId=/);
  await expect(page).toHaveURL(new RegExp(`q=${tag}-2`));
  await expect(page.getByRole("dialog").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).not.toHaveURL(/orderId=/);
  await seen(page, 2);
  await expect(box(page)).toHaveValue(`${tag}-2`);
});

test("no answer from the server: the form says so and unlocks", async ({ page, consoleGuard }) => {
  consoleGuard.allow(/Failed to load resource|ERR_FAILED/);
  await signIn(page, "admin", `/orders?q=${tag}&groupBy=status`);
  await (await part(page, "Favourites")).getByRole("button", { name: "Save current search" }).click();
  const dialog = page.getByRole("dialog", { name: "Save this search" });
  await dialog.getByLabel("Name").fill(`${tag} offline`);
  await page.route("**/*", (route) => (route.request().method() === "POST" ? route.abort() : route.continue()));
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByText("No reply from the server. Check your connection, then try again.")).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await group(page, /^Pending/).click();
  await expect(page.getByText("These rows could not be loaded.")).toBeVisible();
  await page.unroute("**/*");
  await page.getByRole("button", { name: "Try again" }).click();
  await seen(page, 1, 2);
});

async function assertUnclipped(panel: ReturnType<typeof searchPanel>, locator: ReturnType<Page["getByLabel"]>) {
  await expect(locator).toBeVisible();
  await expect
    .poll(async () =>
      locator.evaluate((el) => {
        const box = el.getBoundingClientRect();
        let node: HTMLElement | null = el.parentElement;
        while (node) {
          const style = getComputedStyle(node);
          const clips = /(auto|scroll|hidden)/.test(`${style.overflow}${style.overflowY}${style.overflowX}`);
          if (clips) {
            const parent = node.getBoundingClientRect();
            if (box.bottom > parent.bottom + 1 || box.top < parent.top - 1 || box.right > parent.right + 1 || box.left < parent.left - 1) {
              return `${el.tagName} clipped by ${node.getAttribute("aria-label") ?? node.className}`;
            }
          }
          node = node.parentElement;
        }
        return box.width > 0 && box.height > 0 ? null : "empty box";
      })
    )
    .toBeNull();
  const panelBox = (await panel.boundingBox())!;
  const box = (await locator.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(panelBox.y - 1);
  expect(box.y + box.height).toBeLessThanOrEqual(panelBox.y + panelBox.height + 1);
}

for (const path of ["/catalog", "/orders"] as const) {
  test(`${path}: custom filter Field, Condition, Value and Add stay visible`, async ({ page }) => {
    await signIn(page, "admin", path);
    const filters = await part(page, "Filters");
    const extra = filters.getByRole("button", { name: path === "/orders" ? /^Channel/ : /^Brand/ });
    if (await extra.count() && (await extra.getAttribute("aria-expanded")) === "false") await extra.click();
    await filters.getByRole("button", { name: "Add custom filter" }).click();
    const form = filters.getByRole("form", { name: "Add custom filter" });
    const panel = searchPanel(page);
    await expect(form).toBeVisible();
    await assertUnclipped(panel, form.getByLabel("Field"));
    await assertUnclipped(panel, form.getByLabel("Condition"));
    await assertUnclipped(panel, form.getByLabel("Value"));
    await assertUnclipped(panel, form.getByRole("button", { name: "Add filter" }));
    if (path === "/orders") {
      await form.getByLabel("Field").selectOption({ label: "Customer" });
      await form.getByLabel("Condition").selectOption({ index: 0 });
    } else {
      await form.getByLabel("Field").selectOption({ label: "SKU" });
      await form.getByLabel("Condition").selectOption({ index: 0 });
    }
    await form.getByLabel("Value").fill("contrast-check");
    await form.getByRole("button", { name: "Add filter" }).click();
    // The phone sheet covers the search line, so the new chip is only visible after Show results / Escape.
    if (isPhone()) await closeSearchPanel(page);
    await expect(page.getByRole("button", { name: /contrast-check/ })).toBeVisible();
    await screenCheck(page);
  });
}

test("deals: a default that only groups still lets the board open", async ({ page }) => {
  await signIn(page, "admin", "/crm/deals?groupBy=stage");
  await (await part(page, "Favourites")).getByRole("button", { name: "Save current search" }).click();
  const dialog = page.getByRole("dialog", { name: "Save this search" });
  await dialog.getByLabel("Name").fill(`${tag} board`);
  await dialog.getByLabel("Use as default").check();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await page.goto("/crm/deals");
  await expect(page).toHaveURL(/groupBy=stage/);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(page.getByRole("region", { name: "New lead" })).toBeVisible();
  await cleanFavourites();
});

for (const [url, groupName] of [
  ["/inventory", "Location"],
  ["/inventory/ledger", "Movement"],
  ["/quotations", "Status"],
  ["/invoices", "Status"],
  ["/procurement", "Status"],
  ["/procurement/suppliers", "Currency"],
  ["/logistics", "Status"],
  ["/crm?segment=lead", "Status"],
  ["/crm?segment=b2b", "Assigned to"],
  ["/crm/deals?view=table", "Stage"],
  ["/reconciliation/settlements", "Status"],
  ["/reconciliation/freight", "Status"],
] as const) {
  test(`${url}: search, group and sort`, async ({ page }) => {
    await signIn(page, "admin", url);
    await screenCheck(page);
    const groups = await part(page, "Group by");
    await screenCheck(page);
    await groups.getByRole("checkbox", { name: groupName, exact: true }).click();
    await closeSearchPanel(page);
    await expect(page).toHaveURL(/groupBy=/);
    await waitForNetworkQuiet(page);
    const headers = page.locator("tr[data-group]");
    if (await headers.count()) {
      await headers.first().getByRole("button").click();
      await expect(headers.first().getByRole("button")).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText("Loading rows…")).toHaveCount(0);
      await expect(page.getByText("These rows could not be loaded.")).toHaveCount(0);
    }
    await screenCheck(page);
    await chip(page, `Grouped by ${groupName}`).click();
    await expect(page).not.toHaveURL(/groupBy=/);
    const sortable = page.locator("th[aria-sort] button").first();
    await sortable.click();
    await expect(page).toHaveURL(/sort=/);
    await expect(page.locator("th[aria-sort='ascending'], th[aria-sort='descending']")).toHaveCount(1);
    await box(page).fill("no-such-thing-zz");
    await expect(page).toHaveURL(/q=no-such-thing-zz/);
    await waitForNetworkQuiet(page);
    await expect(page.locator("table", { has: page.locator("th[aria-sort]") }).locator("tbody tr")).toHaveCount(1);
    await screenCheck(page);
  });
}
