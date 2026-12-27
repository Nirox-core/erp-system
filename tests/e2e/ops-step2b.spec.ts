import type { Locator, Page } from "@playwright/test";
import postgres from "postgres";

import { chip, closeSearchPanel, expect, expectNoHorizontalOverflow, expectSaved, openSearchPanel, pickFilter, screenCheck, signIn, test, waitForNetworkQuiet } from "./fixtures";

/**
 * Step 2B: Items and Products in the catalog, associated items and services, the cost breakdown, default extra costs, and the
 * "Also pack" reminder while picking and packing.
 */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
/** 100 + 8% + 3, 2 x 111 + 12 + 3, and the labels of the cost section. */
const COST_TEXT = /111\.00|237\.00|purchase price|extra cost|cost price|cost breakdown|margin/i;
/** Keys of the data itself; the message catalogue has a group called extraCosts too, which is an object. */
const COST_DATA = /(?:costPrice|purchaseCost|componentCost|effectiveCost|extraCost|marginPct)\\*":|extraCosts\\*":\[/;

let tag = "";
let [soap, box, service, set, oldSet, supplier] = ["", "", "", "", "", ""];
let [soapId, setId, orderId, orderNumber] = ["", "", "", ""];
let savedDefaults: { label: string; basis: string; value: string; sort_order: number }[] = [];

async function db<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

const drawerOf = (page: Page) => page.getByRole("dialog").first();
const tabs = (page: Page) => page.getByRole("navigation", { name: "Catalog sections" });
const rowOf = (page: Page, sku: string) => page.getByRole("row").filter({ has: page.getByRole("button", { name: sku, exact: true }) });
const lines = (scope: Locator) => scope.getByTestId("extra-cost-line");
const line = (scope: Locator, n: number) => lines(scope).nth(n - 1);
const idFromUrl = (page: Page, param: string) => new URL(page.url()).searchParams.get(param)!;

async function removeExtras(scope: Locator) {
  while ((await lines(scope).count()) > 0) await scope.getByRole("button", { name: "Remove extra cost 1" }).click();
}

async function addExtra(scope: Locator, n: number, name: string, basis: "percent" | "amount", value: string) {
  await scope.getByRole("button", { name: "Add extra cost" }).click();
  await line(scope, n).getByLabel("Extra cost", { exact: true }).selectOption(name);
  await line(scope, n).getByLabel("Percent or amount").selectOption(basis);
  await line(scope, n).getByLabel("Extra cost value").fill(value);
}

async function saveNew(page: Page) {
  await drawerOf(page).getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(/created=saved/, { timeout: 60_000 });
  await waitForNetworkQuiet(page);
  return idFromUrl(page, "productId");
}

/** Nothing in the drawer is wider than the drawer; the page itself cannot show that. */
async function drawerFits(page: Page) {
  const [content, visible] = await drawerOf(page).locator(".overflow-y-auto").first().evaluate((el) => [el.scrollWidth, el.clientWidth]);
  expect(content).toBeLessThanOrEqual(visible!);
  await screenCheck(page);
}

async function searchPicker(scope: Locator, label: string, sku: string, found: boolean) {
  await scope.getByLabel(label).fill(sku);
  if (found) await expect(scope.getByRole("listbox").getByRole("option").filter({ hasText: sku })).toBeVisible({ timeout: 30_000 });
  else await expect(scope.getByText("No matching SKUs")).toBeVisible({ timeout: 30_000 });
}

test.describe.configure({ mode: "serial", timeout: 180_000 });

test.beforeAll(async ({}, info) => {
  tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
  [soap, box, service, set, oldSet, supplier] = [`S2B-SOAP-${tag}`, `S2B-GBOX-${tag}`, `S2B-TRANS-${tag}`, `S2B-SET-${tag}`, `S2B-OLD-${tag}`, `Box maker ${tag}`];
  await db(async (sql) => {
    savedDefaults = await sql`select label, basis, value::text as value, sort_order from public.tenant_default_extra_costs where tenant_id = ${TENANT_ONE}`;
    await sql`delete from public.tenant_default_extra_costs where tenant_id = ${TENANT_ONE}`;
    await sql`insert into public.suppliers (tenant_id, name, currency) values (${TENANT_ONE}, ${supplier}, 'INR')`;
  });
});
test.afterAll(async () => {
  await db(async (sql) => {
    await sql`delete from public.tenant_default_extra_costs where tenant_id = ${TENANT_ONE}`;
    for (const d of savedDefaults) await sql`insert into public.tenant_default_extra_costs (tenant_id, label, basis, value, sort_order) values (${TENANT_ONE}, ${d.label}, ${d.basis}, ${d.value}, ${d.sort_order})`;
  });
});

test("default extra costs in Settings: wrong input is named, saved lines stay", async ({ page }) => {
  await signIn(page, "admin", "/settings");
  const card = page.locator("#default-extra-costs");
  await expect(card).toContainText("Items and products you already have never change.");
  await addExtra(card, 1, "Shipping", "percent", "1001");
  await card.getByRole("button", { name: "Save default extra costs" }).click();
  await expect(card.getByText("Use a percentage up to 1000.")).toBeVisible();
  await expect(page.locator("[data-toast-item='error']").first()).toContainText("Extra cost value");
  await line(card, 1).getByLabel("Extra cost value").fill("8");
  await card.getByRole("button", { name: "Save default extra costs" }).click();
  await expectSaved(page);
  await waitForNetworkQuiet(page);
  await expect(line(card, 1).getByLabel("Extra cost value")).toHaveValue("8");
  await screenCheck(page);

  // Someone else saves meanwhile: this tab is refused, nothing is overwritten.
  await db((sql) => sql`update public.tenant_default_extra_costs set updated_at = now() + interval '1 second' where tenant_id = ${TENANT_ONE}`);
  await line(card, 1).getByLabel("Extra cost value").fill("9");
  await card.getByRole("button", { name: "Save default extra costs" }).click();
  await expect(card.getByText(/changed since you opened it/)).toBeVisible({ timeout: 30_000 });
  const [row] = await db((sql) => sql<{ v: string }[]>`select trim_scale(value)::text as v from public.tenant_default_extra_costs where tenant_id = ${TENANT_ONE}`);
  expect(row!.v).toBe("8");
});

test("selling item: defaults are filled in, 100 + 8% + 3 = 111 while typing and after saving", async ({ page }) => {
  await signIn(page, "admin", "/catalog");
  await page.getByRole("button", { name: "Add item" }).click();
  const drawer = drawerOf(page);
  await expect(drawer.getByLabel("Item type")).toHaveValue("goods");
  await expect(lines(drawer)).toHaveCount(1);
  await expect(line(drawer, 1).getByLabel("Extra cost", { exact: true })).toHaveValue("Shipping");
  await expect(line(drawer, 1).getByLabel("Extra cost value")).toHaveValue("8");

  await drawer.getByLabel("Master SKU").fill(soap);
  await drawer.getByLabel("Product name").fill(`Soap ${tag}`);
  await drawer.getByLabel("Selling price").fill("150");
  await expect(drawer.getByTestId("full-cost")).toHaveText("Unknown");
  await drawer.getByLabel("Purchase price", { exact: true }).fill("100.00");
  await addExtra(drawer, 2, "Packing charge", "amount", "3.00");
  await expect(drawer.getByTestId("full-cost")).toContainText("111.00");
  await expect(drawer.getByTestId("margin")).toHaveText("26.00%");
  await expect(drawer.getByText("Supplier shipping entered on a purchase order is already included in the purchase price; don't add it twice.")).toBeVisible();
  await drawerFits(page);

  // A wrong value: named in the pop-up and next to the field.
  await line(drawer, 2).getByLabel("Extra cost value").fill("3,00");
  await expect(drawer.getByTestId("full-cost")).toHaveText("Unknown");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(page.locator("[data-toast-item='error']").first()).toContainText("Extra cost value");
  await expect(line(drawer, 2).getByLabel("Extra cost value")).toHaveAttribute("aria-invalid", "true");
  await line(drawer, 2).getByLabel("Extra cost value").fill("3.00");
  soapId = await saveNew(page);
  await expect(drawer.getByTestId("full-cost")).toContainText("111.00");
  await page.goto(`/catalog?q=${soap}`);
  await expect(rowOf(page, soap)).toContainText("111.00");
  await expect(rowOf(page, soap)).toContainText("Selling item");

  // Another edit keeps the purchase price; clearing it on purpose clears it.
  await page.goto(`/catalog?productId=${soapId}`);
  await waitForNetworkQuiet(page);
  await drawer.getByLabel("Product name").fill(`Soap bar ${tag}`);
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expectSaved(page);
  const cost = () => db(async (sql) => (await sql<{ p: string | null; c: string | null }[]>`select purchase_cost::text as p, cost_price::text as c from public.products where id = ${soapId}`)[0]);
  expect(await cost()).toEqual({ p: "100.0000", c: "111.0000" });
  await drawer.getByLabel("Purchase price", { exact: true }).fill("");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expectSaved(page);
  expect(await cost()).toEqual({ p: null, c: null });
  await drawer.getByLabel("Purchase price", { exact: true }).fill("100");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expectSaved(page);
  expect(await cost()).toEqual({ p: "100.0000", c: "111.0000" });

  await drawer.getByRole("tab", { name: "Inventory" }).click();
  await drawer.getByRole("button", { name: /^Adjust / }).first().click();
  const sheet = page.getByRole("dialog").last();
  await sheet.getByLabel("Movement").selectOption("receipt");
  await sheet.getByLabel("Quantity change").fill("20");
  await sheet.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1, { timeout: 30_000 });
});

test("gift box as an associated item: no selling price, no Channels, counted, bought on a purchase order", async ({ page }) => {
  await signIn(page, "admin", "/catalog?new=1");
  const drawer = drawerOf(page);
  await expect(drawer.getByLabel("Count stock")).toHaveCount(0);
  await drawer.getByLabel("Item type").selectOption("associated");
  await expect(drawer.getByLabel("Selling price")).toBeHidden();
  await expect(drawer.getByLabel("MRP")).toBeHidden();
  await expect(drawer.getByTestId("margin")).toHaveCount(0);
  await expect(drawer.getByLabel("Count stock")).toBeChecked();
  await expect(drawer.getByText("Running out never stops a sale.")).toBeVisible();
  await drawer.getByLabel("Master SKU").fill(box);
  await drawer.getByLabel("Product name").fill("Gift box");
  await drawer.getByLabel("Purchase price", { exact: true }).fill("12.00");
  await removeExtras(drawer);
  await expect(drawer.getByTestId("full-cost")).toContainText("12.00");
  await drawerFits(page);
  await saveNew(page);
  await expect(drawer.getByRole("tab")).toHaveText(["Details", "Inventory", "History"]);

  await page.goto("/procurement");
  await page.getByRole("button", { name: "New purchase order" }).click();
  await drawer.getByLabel("Supplier").selectOption({ label: supplier });
  await drawer.getByLabel("Search SKU").fill(box);
  await drawer.getByRole("option").filter({ hasText: box }).getByRole("button").click();
  await drawer.getByLabel("Quantity").fill("10");
  await drawer.getByLabel("Unit price").fill("12");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(/poId=/);
  await drawer.getByRole("button", { name: "Send to supplier" }).click();
  await drawer.getByRole("button", { name: "Receive goods" }).click();
  await drawer.getByLabel("Quantity to receive").fill("10");
  await drawer.getByRole("button", { name: "Confirm receipt" }).click();
  await expect(drawer.getByText(/Receipt .* posted\./)).toBeVisible({ timeout: 30_000 });
  await page.goto(`/catalog?q=${box}&itemKind=associated`);
  await expect(rowOf(page, box)).toContainText("Associated item");
  await expect(rowOf(page, box)).toContainText(/(?<!\d)10(?!\d)/);
  await expect(rowOf(page, box)).toContainText("12.00");
});

test("transport as a service: no stock, size, expiry or Channels; its own settings", async ({ page }) => {
  await signIn(page, "admin", "/catalog?new=1");
  const drawer = drawerOf(page);
  await drawer.getByLabel("Item type").selectOption("service");
  for (const label of [/^Weight/, /^Length/, "Default reorder point", "Track batches and expiry dates", "Track inventory for this SKU"]) await expect(drawer.getByLabel(label)).toBeHidden();
  await drawer.getByLabel("Master SKU").fill(service);
  await drawer.getByLabel("Product name").fill(`Transport charge ${tag}`);
  await drawer.getByLabel("Selling price").fill("60");
  await drawer.getByLabel("Transport / freight service").check();
  await drawer.getByLabel("Service GST mode").selectOption("same_as_goods");
  await expect(drawer.getByText(/highest GST rate among the goods/)).toBeVisible();
  await removeExtras(drawer);
  await drawerFits(page);
  const id = await saveNew(page);
  await expect(drawer.getByRole("tab")).toHaveText(["Details", "History"]);
  await expect(drawer.getByLabel("Transport / freight service")).toBeChecked();
  const [row] = await db((sql) => sql`select item_kind, is_transport_service, service_tax_mode, track_inventory from public.products where id = ${id}`);
  expect(row).toEqual({ item_kind: "service", is_transport_service: true, service_tax_mode: "same_as_goods", track_inventory: false });
});

test("a Product from 2 soap + 1 gift box + 3.00 = 237.00; older sets are under Products", async ({ page }) => {
  // A set made before this step: a bundle row and its recipe.
  await db(async (sql) => {
    const [old] = await sql<{ id: string }[]>`
      insert into public.products (tenant_id, sku, name, selling_price, is_bundle, track_inventory) values (${TENANT_ONE}, ${oldSet}, 'Older set', 300, true, false) returning id`;
    await sql`insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) values (${TENANT_ONE}, ${old!.id}, ${soapId}, 1)`;
  });
  await signIn(page, "admin", `/catalog?q=${tag}`);
  await expect(rowOf(page, oldSet)).toHaveCount(0);
  await tabs(page).getByRole("link", { name: /^Products/ }).click();
  await expect(page).toHaveURL(/section=products/);
  await expect(rowOf(page, oldSet)).toContainText("Product");
  await expect(rowOf(page, soap)).toHaveCount(0);

  await page.getByRole("button", { name: "Add product" }).click();
  const drawer = drawerOf(page);
  await expect(drawer.getByLabel("Item type")).toHaveCount(0);
  await expect(drawer.getByLabel("Purchase price", { exact: true })).toHaveCount(0);
  await expect(lines(drawer)).toHaveCount(1); // the default 8%
  await removeExtras(drawer);
  await drawer.getByLabel("Master SKU").fill(set);
  await drawer.getByLabel("Product name").fill(`Gift set ${tag}`);
  await drawer.getByLabel("Selling price").fill("500");

  const picker = "Add item to this product";
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(page.locator("[data-toast-item='error']").first()).toContainText("Items in this product");
  await searchPicker(drawer, picker, service, false);
  await searchPicker(drawer, picker, oldSet, false);
  await searchPicker(drawer, picker, box, true);
  await drawer.getByLabel(picker).press("Enter");
  await expect(drawer.getByTestId("recipe-line")).toContainText("Associated item");
  await expect(drawer.getByText("This product already includes an associated item (e.g., box/packaging); don't add the same cost again under Extra costs.")).toBeVisible();
  // Only a box: refused at the list.
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(drawer.getByText("A product needs at least one selling item, not only boxes and tape.")).toBeVisible();
  await searchPicker(drawer, picker, soap, true);
  await drawer.getByLabel(picker).press("Enter");
  await drawer.getByLabel(`Quantity of ${soap}`).fill("2");
  await addExtra(drawer, 1, "Packing charge", "amount", "3.00");
  await expect(drawer.getByText("234.00")).toBeVisible();
  await expect(drawer.getByTestId("full-cost")).toContainText("237.00");
  await drawerFits(page);
  setId = await saveNew(page);
  await expect(drawer.getByTestId("full-cost")).toContainText("237.00");
  const saved = () => db(async (sql) => (await sql<{ c: string; q: string }[]>`
    select (select sum(b.quantity)::int::text from public.product_bundle_items b where b.bundle_product_id = p.id) as q, p.purchase_cost::text as c from public.products p where p.id = ${setId}`)[0]);
  expect(await saved()).toEqual({ q: "3", c: null });

  // One Save covers the items, the extra costs and the rest; a stale tab changes none of them.
  await drawer.getByLabel(`Quantity of ${soap}`).fill("3");
  await expect(drawer.getByTestId("full-cost")).toContainText("348.00");
  await db((sql) => sql`update public.products set updated_at = now() + interval '1 second' where id = ${setId}`);
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(drawer.getByText(/changed since you opened it/)).toBeVisible({ timeout: 30_000 });
  expect((await saved())!.q).toBe("3");
  await page.goto(`/catalog?productId=${setId}`);
  await waitForNetworkQuiet(page);
  await expect(page.locator("nav[aria-label='Catalog sections'] a[aria-current]")).toHaveText(/^Products/);
  await expect(drawer.getByLabel(`Quantity of ${soap}`)).toHaveValue("2");
  await page.goto(`/catalog?section=products&q=${set}`);
  await expect(rowOf(page, set)).toContainText("237.00");
  await screenCheck(page);
});

test("the section and its filters survive reload, Back and closing the drawer", async ({ page }) => {
  await signIn(page, "admin", `/catalog?q=${tag}`);
  await expect(tabs(page).getByRole("link", { name: /^Items 3$/ })).toHaveAttribute("aria-current", "page");
  await expect(tabs(page).getByRole("link", { name: /^Products 2$/ })).toBeVisible();
  await pickFilter(page, "Item type", "Service");
  await expect(page).toHaveURL(/itemKind=service/);
  await closeSearchPanel(page);
  await expect(rowOf(page, service)).toContainText("Not counted");
  await expect(rowOf(page, soap)).toHaveCount(0);
  await page.reload();
  await expect(chip(page, "Item type: Service")).toBeVisible();
  await expect(rowOf(page, service)).toBeVisible();
  await page.getByRole("button", { name: service, exact: true }).click();
  await expect(page).toHaveURL(/productId=/);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/section=items.*|itemKind=service/);
  await expect(page).not.toHaveURL(/productId=/);
  await tabs(page).getByRole("link", { name: /^Products/ }).click();
  await expect(chip(page, "Item type: Service")).toHaveCount(0);
  await expect(rowOf(page, set)).toBeVisible();
  await expect(page.getByRole("search").getByRole("textbox")).toHaveValue(tag);
  await expect((await openSearchPanel(page)).getByRole("button", { name: /^Item type/ })).toHaveCount(0);
  await closeSearchPanel(page);
  await page.goBack();
  await expect(rowOf(page, service)).toBeVisible();
  await expect(chip(page, "Item type: Service")).toBeVisible();
  await page.goBack();
  await page.goBack();
  await page.goBack();
  await expect(rowOf(page, soap)).toBeVisible();
  await expect(chip(page, "Item type: Service")).toHaveCount(0);
  await screenCheck(page);
});

test("a link without a section opens the tab where its matches are", async ({ page }) => {
  await signIn(page, "admin", `/catalog?q=${set}`);
  await expect(tabs(page).getByRole("link", { name: /^Products 1$/ })).toHaveAttribute("aria-current", "page");
  await expect(rowOf(page, set)).toBeVisible();
  // Asked for by name, Items stays open even when it is empty.
  await page.goto(`/catalog?section=items&q=${set}`);
  await expect(page.getByText("No items match these filters.")).toBeVisible();
  await expect(tabs(page).getByRole("link", { name: /^Items 0$/ })).toHaveAttribute("aria-current", "page");
});

test("order search offers the service and the Product, never the box; purchase orders no service", async ({ page }) => {
  await signIn(page, "admin", "/orders");
  await page.getByRole("button", { name: "New order" }).click();
  const drawer = drawerOf(page);
  await searchPicker(drawer, "Add SKU", box, false);
  await searchPicker(drawer, "Add SKU", service, true);
  await expect(drawer.getByRole("listbox").getByRole("option").filter({ hasText: service })).toContainText("Service");
  await searchPicker(drawer, "Add SKU", set, true);
  await drawer.getByLabel("Add SKU").press("Enter");
  await expect(drawer.getByText(new RegExp(`${set} · `))).toBeVisible();
  await drawer.getByLabel("Customer name").fill(`Gift buyer ${tag}`);
  await drawer.getByLabel("Confirm and reserve stock").check();
  await drawer.getByRole("button", { name: "Create order" }).click();
  await page.waitForURL(/orderId=/, { timeout: 60_000 });
  orderId = idFromUrl(page, "orderId");
  orderNumber = await db(async (sql) => (await sql<{ n: string }[]>`select order_number as n from public.orders where id = ${orderId}`)[0]!.n);

  await page.goto("/procurement");
  await page.getByRole("button", { name: "New purchase order" }).click();
  await searchPicker(drawer, "Search SKU", service, false);
  await searchPicker(drawer, "Search SKU", box, true);
  await expectNoHorizontalOverflow(page);
});

test("POS does not sell the box", async ({ page }) => {
  await signIn(page, "admin", "/pos");
  const code = `S2B-${tag}`.slice(0, 20);
  const register = page.locator("form").filter({ has: page.getByRole("button", { name: "New register" }) });
  await register.getByLabel("Code", { exact: true }).fill(code);
  await register.getByLabel("Name", { exact: true }).fill("Step 2B till");
  await page.getByRole("button", { name: "New register" }).click();
  await expect(page.getByText("Register created.")).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Register", { exact: true }).selectOption({ label: `${code} — Step 2B till` });
  await page.getByRole("button", { name: "Open session" }).click();
  await expect(page.getByText(/^Session open/).first()).toBeVisible({ timeout: 30_000 });
  const scan = page.getByLabel("SKU or barcode");
  await scan.fill(box);
  await scan.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: /./ }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Quantity", { exact: true })).toHaveCount(0);
  await scan.fill(service);
  await scan.press("Enter");
  // Transport is charged once, by its amount.
  await expect(page.getByLabel("Transport amount")).toHaveValue(/^60/, { timeout: 30_000 });
  await screenCheck(page);
});

test("pick list and packing remind of the gift box; it is never scanned", async ({ page }) => {
  await signIn(page, "warehouse", `/orders?q=${orderNumber}`);
  await page.getByLabel(`Select ${orderNumber}`).check();
  await page.getByRole("button", { name: "Combined pick list" }).click();
  await drawerOf(page).getByRole("button", { name: "Create pick list" }).click();
  await page.waitForURL(/\/logistics\/pick-lists\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("note")).toContainText("Also pack: 1 × Gift box");
  await expect(page.getByRole("region", { name: "Items to pick" })).not.toContainText(box);
  await expect(page.locator("body")).not.toContainText(/₹\s?\d/);
  await screenCheck(page);

  await page.goto(`/logistics/packing?order=${orderId}`);
  await expect(page.getByRole("note")).toContainText("Also pack: 1 × Gift box");
  const items = page.getByRole("region", { name: "Items to scan" });
  await expect(items).not.toContainText(box);
  await expect(page.locator("body")).not.toContainText(/₹\s?\d/);
  await screenCheck(page);
  const complete = page.getByRole("button", { name: "Complete packing" });
  await expect(complete).toBeDisabled();
  for (const n of [1, 2]) {
    await page.locator("#pack-scan").fill(soap);
    await page.locator("#pack-scan").press("Enter");
    await expect(page.getByText(`${soap}: ${n} of 2`)).toBeVisible();
  }
  await complete.click();
  await expect(page.getByText(`${orderNumber} is packed.`)).toBeVisible({ timeout: 30_000 });
});

for (const role of ["warehouse", "sales", "viewer"] as const) {
  test(`${role} sees no purchase price, extra cost or cost price in Items, Products or History`, async ({ page }) => {
    // Positive control: the manager's page does carry them, so the same check means something.
    await signIn(page, "admin", `/catalog?productId=${setId}`);
    await expect(drawerOf(page)).toContainText("237.00");
    for (const id of [soapId, setId]) expect(COST_DATA.test(await (await page.request.get(`/catalog?productId=${id}`)).text())).toBe(true);
    await page.context().clearCookies();
    await signIn(page, role, `/catalog?q=${tag}`);
    for (const path of [`/catalog?q=${tag}`, `/catalog?section=products&q=${tag}`, `/catalog?productId=${soapId}`, `/catalog?productId=${setId}`]) {
      const html = await (await page.goto(path))!.text();
      expect(html.match(COST_DATA)?.[0], path).toBeUndefined();
      await waitForNetworkQuiet(page);
      expect(await page.locator("body").innerText(), path).not.toMatch(COST_TEXT);
      if (!path.includes("productId")) continue;
      await drawerOf(page).getByRole("tab", { name: "History" }).click();
      await waitForNetworkQuiet(page);
      expect(await drawerOf(page).innerText(), path).not.toMatch(COST_TEXT);
      await expectNoHorizontalOverflow(page);
    }
    await page.goto("/settings");
    await waitForNetworkQuiet(page);
    await expect(page.locator("#default-extra-costs")).toHaveCount(0);
    expect(await page.locator("body").innerText()).not.toMatch(COST_TEXT);
    await screenCheck(page);
  });
}

test("CSV drawer explains the type column and what cost_price means", async ({ page }) => {
  await signIn(page, "admin", "/catalog");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const drawer = drawerOf(page);
  for (const text of [/selling .*associated .*service .*product/, "cost_price is imported as the purchase price"]) await expect(drawer.getByText(text)).toBeVisible();
  const csv = ["sku,name,type,selling_price,cost_price,stock_qty,bundle_items", `S2B-NEW-${tag},Ribbon,associated,,2,5,`, `S2B-SVC-${tag},Wrapping,service,20,,3,`, `S2B-ODD-${tag},Odd,gadget,1,,,`, `S2B-MT-${tag},Empty set,product,10,,,`].join("\n");
  await drawer.getByLabel(/CSV file/).setInputFiles({ name: "types.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await drawer.getByRole("button", { name: "Run dry-run preview" }).click();
  await expect(drawer.getByText("Dry-run preview")).toBeVisible({ timeout: 30_000 });
  await expect(drawer.getByRole("button", { name: "Confirm import" })).toBeDisabled();
  const table = drawer.getByRole("table");
  // Codes such as "invalid_type" never reach the screen.
  await expect(table.locator("p.text-destructive").first()).toBeVisible();
  for (const text of await table.locator("p.text-destructive, p.text-muted-foreground").allInnerTexts()) expect(text).not.toMatch(/^\w+: [a-z_]+$|catalog\.import/);
  await expectNoHorizontalOverflow(page);
});
