import type { Browser, Locator, Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

/**
 * Step 4B: the transport charge (Settings, orders, quotations, POS), GST changed without a reason, "Also save on the item",
 * and the item's own rate on purchase orders and debit notes.
 */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
type Config = Record<string, unknown>;

let tag = "";
let [goods, other, supplier, till] = ["", "", "", ""];
let original: Config;
let base: Config;

async function db<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}
const writeConfig = (config: Config) =>
  db((sql) => sql`update public.tax_profiles set config = ${sql.json(config as never)} where tenant_id = ${TENANT_ONE} and is_default`);
const readConfig = async () =>
  (await db((sql) => sql<{ config: Config }[]>`select config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default`))[0]!.config;
const taxCodeOf = async (sku: string) => (await db((sql) => sql<{ c: string }[]>`select tax_code as c from public.products where tenant_id = ${TENANT_ONE} and sku = ${sku}`))[0]!.c;

const drawerOf = (page: Page) => page.getByRole("dialog").first();
const card = (page: Page) => page.getByRole("region", { name: "Transport charge" });
const transportOf = (scope: Locator) => scope.getByRole("region", { name: "Transport charge" });
const idFromUrl = (page: Page, param: string) => new URL(page.url()).searchParams.get(param)!;

/** Nothing in the drawer is wider than the drawer; the page itself cannot show that. */
async function drawerFits(page: Page) {
  const wide = await drawerOf(page).evaluate((el) =>
    [el, ...el.querySelectorAll(".overflow-y-auto")].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => `${e.className}: ${e.scrollWidth} > ${e.clientWidth}`)
  );
  expect(wide).toEqual([]);
  await screenCheck(page);
}

async function pick(page: Page, label: string, sku: string) {
  await drawerOf(page).getByLabel(label).fill(sku);
  await drawerOf(page).getByLabel(label).press("Enter");
  await expect(drawerOf(page).getByTestId("line-tax").first()).toBeVisible({ timeout: 30_000 });
}
async function newOrder(page: Page, sku: string, buyer: string) {
  await page.goto("/orders?new=1");
  await pick(page, "Add SKU", sku);
  await drawerOf(page).getByLabel("Customer name").fill(buyer);
  await drawerOf(page).getByLabel("Place of supply").fill("27");
  await drawerOf(page).getByLabel("Confirm and reserve stock").check();
}
async function createOrder(page: Page) {
  await drawerOf(page).getByRole("button", { name: "Create order" }).click();
  await page.waitForURL(/orderId=/, { timeout: 60_000 });
  return idFromUrl(page, "orderId");
}
async function pdfText(page: Page, path: string) {
  const res = await page.request.get(path);
  expect(res.status(), path).toBe(200);
  return (await res.body()).toString("latin1");
}
async function openTill(page: Page) {
  await page.goto("/pos");
  await page.getByLabel("Register", { exact: true }).selectOption({ label: `${till} — Step 4B till` });
  await expect(page.getByText(/^Session open ·/)).toBeVisible({ timeout: 30_000 });
}
async function scan(page: Page, sku: string) {
  await page.getByLabel("SKU or barcode").fill(sku);
  await page.getByLabel("SKU or barcode").press("Enter");
  await expect(page.getByLabel("Quantity", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
}
async function openPublic(browser: Browser, page: Page, path: string) {
  // A buyer has no session and no staff cookies.
  const context = await browser.newContext({ viewport: page.viewportSize(), baseURL: new URL(page.url()).origin });
  const buyer = await context.newPage();
  await buyer.goto(path);
  return { buyer, context };
}

test.describe.configure({ mode: "serial", timeout: 180_000 });

test.beforeAll(async ({}, info) => {
  tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
  [goods, other, supplier, till] = [`S4B-GOODS-${tag}`, `S4B-OTHER-${tag}`, `S4B maker ${tag}`, `S4B${tag}`.slice(0, 20)];
  original = await readConfig();
  base = { ...original, home_region: "27", prices_include_tax: false, default_rate: "18", rates: { GST5: "5", GST12: "12" } };
  delete base.defaultTransportProductId;
  await writeConfig(base);
  await db(async (sql) => {
    for (const [sku, name] of [[goods, "Step 4B goods"], [other, "Step 4B other"]] as const) {
      await sql`insert into public.products (tenant_id, sku, name, selling_price, purchase_cost, tax_code, hsn_sac) values (${TENANT_ONE}, ${sku}, ${name}, 1000, 400, 'GST5', '6109')`;
      await sql`
        insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
        select p.tenant_id, w.id, p.id, 'available', 50, 0, 'opening', 'e2e-4b-' || p.id || w.id
        from public.products p join public.warehouses w on w.tenant_id = p.tenant_id where p.tenant_id = ${TENANT_ONE} and p.sku = ${sku}`;
    }
    await sql`insert into public.suppliers (tenant_id, name, currency) values (${TENANT_ONE}, ${supplier}, 'INR')`;
  });
});
test.afterAll(async () => {
  if (original) await writeConfig(original);
  await db((sql) => sql`update public.products set tax_code = null where tenant_id = ${TENANT_ONE} and sku in (${goods}, ${other})`);
});

test("POS without a transport item asks to set one up", async ({ page }) => {
  await signIn(page, "admin", "/pos");
  const register = page.locator("form").filter({ has: page.getByRole("button", { name: "New register" }) });
  await register.getByLabel("Code", { exact: true }).fill(till);
  await register.getByLabel("Name", { exact: true }).fill("Step 4B till");
  await page.getByRole("button", { name: "New register" }).click();
  await expect(page.getByText("Register created.")).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Register", { exact: true }).selectOption({ label: `${till} — Step 4B till` });
  await page.getByRole("button", { name: "Open session" }).click();
  await expect(page.getByText(/^Session open ·/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Transport charge" }).click();
  await expect(page.getByRole("link", { name: "Set up a transport item" })).toHaveAttribute("href", "/settings/tax");
  await screenCheck(page);
});

test("Settings: create the transport item, then save the rates and the item again without a reload", async ({ page }) => {
  await signIn(page, "admin", "/settings/tax");
  await page.getByLabel("Rate in percent, row 1").fill("6");
  await card(page).getByRole("button", { name: "Create Transport charge service" }).click();
  await expect(page.getByText(/^SRV-TRANSPORT.* is now the transport item$/).first()).toBeVisible({ timeout: 30_000 });
  await expect(card(page).getByLabel("Default transport item").locator("option:checked")).toContainText("SRV-TRANSPORT");
  await expect(card(page).getByRole("button", { name: "Create Transport charge service" })).toHaveCount(0);
  // The rate being typed is still there, and saving it is not refused as changed by someone else.
  await expect(page.getByLabel("Rate in percent, row 1")).toHaveValue("6");
  await page.getByLabel("Rate in percent, row 1").fill("5");
  await page.getByLabel("Default rate (%)").fill("12");
  await page.getByRole("button", { name: "Save tax rates" }).click();
  await expect(page.getByText("Tax rates saved. New sales use them from now on.").first()).toBeVisible({ timeout: 30_000 });
  await card(page).getByRole("button", { name: "Save transport item" }).click();
  await expect(page.getByText("Transport item saved").first()).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Default rate (%)").fill("18");
  await page.getByRole("button", { name: "Save tax rates" }).click();
  await expect.poll(async () => (await readConfig()).default_rate, { timeout: 30_000 }).toBe("18");
  await expect(page.getByText(/changed since you opened/)).toHaveCount(0);
  await screenCheck(page);
  expect((await readConfig()).defaultTransportProductId).toMatch(/^[0-9a-f-]{36}$/);

  // A colleague's change in between is still refused.
  await db((sql) => sql`update public.tax_profiles set updated_at = now() + interval '1 second' where tenant_id = ${TENANT_ONE} and is_default`);
  await card(page).getByLabel("Default transport item").selectOption("");
  await card(page).getByRole("button", { name: "Save transport item" }).click();
  await expect(card(page).getByRole("alert")).toBeVisible({ timeout: 30_000 });
  expect((await readConfig()).defaultTransportProductId).toBeTruthy();
});

test("Settings: operations choose the item, but not the rates", async ({ page }) => {
  await signIn(page, "ops", "/settings/tax");
  await expect(page.getByLabel("Default rate (%)")).toBeDisabled();
  await expect(card(page).getByLabel("Default transport item")).toBeEnabled();
  await card(page).getByRole("button", { name: "Save transport item" }).click();
  await expect(page.getByText("Transport item saved").first()).toBeVisible({ timeout: 30_000 });
});

test("order: 1,000 at 5% + 100 transport = 1,155; change, stale rate, invoice, locked", async ({ page, browser }) => {
  await signIn(page, "ops", "/orders");
  await newOrder(page, goods, `Transport ${tag}`);
  const drawer = drawerOf(page);
  await transportOf(drawer).getByLabel("Transport amount").fill("100");
  await expect(transportOf(drawer).getByTestId("line-tax")).toHaveText("Tax GST5 · 5%", { timeout: 30_000 });
  await expect(transportOf(drawer).getByLabel("Tax code").locator("option:checked")).toHaveText("Same as goods");
  await expect(drawer.getByText("₹1,155.00").first()).toBeVisible();
  await transportOf(drawer).scrollIntoViewIfNeeded();
  await drawerFits(page);
  await page.screenshot({ path: test.info().outputPath("order-new.png") });
  const orderId = await createOrder(page);
  await expect(drawer.getByText("₹1,155.00").first()).toBeVisible({ timeout: 30_000 });

  // Change the amount; the tax stays as saved.
  const box = transportOf(drawer);
  await box.getByRole("button", { name: /^Change / }).click();
  await expect(box.getByLabel("Transport amount")).toHaveValue(/^100/);
  await box.getByLabel("Transport amount").fill("abc");
  await box.getByRole("button", { name: "Save transport" }).click();
  await expect(box.getByLabel("Transport amount")).toHaveAttribute("aria-invalid", "true");
  await box.getByLabel("Transport amount").fill("200");
  await drawerFits(page);
  await box.getByRole("button", { name: "Save transport" }).click();
  await expect(drawer.getByText("₹1,260.00").first()).toBeVisible({ timeout: 30_000 });

  // Goods GST changed without a reason: transport is now behind, one click brings it along.
  await drawer.getByRole("button", { name: "Change tax" }).click();
  await drawer.getByLabel("Tax code").selectOption("GST12");
  await expect(drawer.getByLabel("Also save this GST on the item")).not.toBeChecked();
  await drawer.getByRole("button", { name: "Save tax" }).click();
  await expect(box.getByText("Goods GST changed to 12%; transport is still at 5%.")).toBeVisible({ timeout: 30_000 });
  await expect(drawer.getByText("Changed by hand", { exact: true })).toBeVisible();
  await expect(drawer.getByText("₹1,330.00").first()).toBeVisible();
  await box.scrollIntoViewIfNeeded();
  await drawerFits(page);
  await page.screenshot({ path: test.info().outputPath("rate-hint.png") });
  await box.getByRole("button", { name: "Update to match goods" }).click();
  await expect(drawer.getByText("₹1,344.00").first()).toBeVisible({ timeout: 30_000 });
  await expect(box.getByText(/Goods GST changed/)).toHaveCount(0);
  expect(await taxCodeOf(goods)).toBe("GST5");
  await expect(drawer.getByText("Check the tax on this order")).toHaveCount(0);
  await expect(drawer.getByText("Check tax")).toHaveCount(0);
  await expect(drawer.getByText(/^Tax changed on line 1 of order/)).toBeVisible();
  await expect(drawer.getByText(/^Service charge changed on order/).first()).toBeVisible();

  // Remove and add again.
  await box.getByRole("button", { name: /^Remove / }).click();
  await box.getByRole("button", { name: "Press again to remove" }).click();
  await expect(drawer.getByText("₹1,120.00").first()).toBeVisible({ timeout: 30_000 });
  await box.getByRole("button", { name: "Add transport charge" }).click();
  await box.getByLabel("Transport amount").fill("100");
  await box.getByRole("button", { name: "Add to order" }).click();
  await expect(drawer.getByText("₹1,232.00").first()).toBeVisible({ timeout: 30_000 });

  // Its own GST by hand, and back: the note goes with the rate it explains.
  await box.getByRole("button", { name: /^Change / }).click();
  await expect(box.getByLabel("Transport amount")).toBeFocused();
  await expect(box.getByLabel("Also save this GST on the item")).toHaveCount(0);
  await box.getByLabel("Tax code").selectOption("GST5");
  await box.getByRole("button", { name: "Save transport" }).click();
  await expect(drawer.getByText("₹1,225.00").first()).toBeVisible({ timeout: 30_000 });
  await expect(drawer.getByText("Changed by hand", { exact: true })).toHaveCount(2);
  await box.getByRole("button", { name: /^Change / }).click();
  await box.getByLabel("Tax code").selectOption({ label: "Same as goods" });
  await box.getByRole("button", { name: "Save transport" }).click();
  await expect(drawer.getByText("₹1,232.00").first()).toBeVisible({ timeout: 30_000 });
  await expect(drawer.getByText("Changed by hand", { exact: true })).toHaveCount(1);

  // Warehouse staff see the line, never what it costs.
  const context = await browser.newContext({ viewport: page.viewportSize()!, baseURL: new URL(page.url()).origin });
  const staff = await context.newPage();
  await signIn(staff, "warehouse", `/orders?orderId=${orderId}`);
  await expect(drawerOf(staff).getByText(/Transport charge/).first()).toBeVisible();
  await expect(transportOf(drawerOf(staff))).toHaveCount(0);
  const html = await (await staff.goto(`/orders?orderId=${orderId}`))!.text();
  await expect(staff.locator("body")).not.toContainText(/₹\s?\d/);
  // The order's own data, not only what is drawn.
  expect(html).not.toMatch(/1232\.0|1120\.0|\\"unitPrice\\":\\"\d/);
  await screenCheck(staff);
  await context.close();

  await drawer.getByLabel("Document type").selectOption("tax_invoice");
  await drawer.getByRole("button", { name: "Issue document" }).click();
  await expect(drawer.getByText(/ issued\.$/)).toBeVisible({ timeout: 30_000 });
  await expect(box.getByText(/already has an invoice.*credit note/)).toBeVisible({ timeout: 30_000 });
  await expect(box.getByRole("button", { name: "Add transport charge" })).toBeDisabled();
  await expect(box.getByRole("button", { name: /^(Change|Remove) / })).toHaveCount(0);
  await drawerFits(page);
  const [invoice] = await db((sql) => sql<{ id: string; total: string }[]>`select id, grand_total::numeric(14,2)::text as total from public.invoices where order_id = ${orderId}`);
  expect(invoice!.total).toBe("1232.00");
  for (const format of ["a4", "thermal"]) {
    const text = await pdfText(page, `/invoices/${invoice!.id}/pdf?format=${format}`);
    expect(text, format).toContain("Transport charge");
    expect(text, format).toContain("9965");
    expect(text, format).toContain("CGST");
  }
});

test("new order: GST without a reason, saved on the item only when ticked", async ({ page }) => {
  await signIn(page, "admin", "/orders");
  await newOrder(page, other, `Item GST ${tag}`);
  const drawer = drawerOf(page);
  await drawer.getByLabel("Tax code").first().selectOption("GST12");
  await expect(drawer.getByTestId("line-tax").first()).toHaveText("Tax GST12 · 12%", { timeout: 30_000 });
  await expect(drawer.getByLabel("Also save this GST on the item")).not.toBeChecked();
  await createOrder(page);
  await expect(drawer.getByText("₹1,120.00").first()).toBeVisible({ timeout: 30_000 });
  await expect(drawer.getByText("Check tax")).toHaveCount(0);
  expect(await taxCodeOf(other)).toBe("GST5");

  await newOrder(page, other, `Item GST ${tag}`);
  await drawer.getByLabel("Tax code").first().selectOption("GST12");
  await drawer.getByLabel("Also save this GST on the item").check();
  await drawerFits(page);
  await createOrder(page);
  await expect(drawer.getByText("₹1,120.00").first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => taxCodeOf(other)).toBe("GST12");
});

test("quotation with transport: portal, order, invoice", async ({ page, browser }) => {
  await signIn(page, "admin", "/quotations?new=1");
  const drawer = drawerOf(page);
  await drawer.getByLabel("Buyer name").fill(`Quote ${tag}`);
  await pick(page, "Add product", goods);
  await transportOf(drawer).getByLabel("Transport amount").fill("100");
  await expect(transportOf(drawer).getByTestId("line-tax")).toContainText("Tax GST5 · 5%", { timeout: 30_000 });
  await expect(drawer.getByText("₹1,155.00").first()).toBeVisible();
  // GST on the goods without a reason; transport follows.
  await drawer.getByRole("listitem").getByLabel("Tax code").selectOption("GST12");
  await expect(transportOf(drawer).getByTestId("line-tax")).toContainText("Tax GST12 · 12%", { timeout: 30_000 });
  await expect(drawer.getByText("₹1,232.00").first()).toBeVisible();
  await transportOf(drawer).scrollIntoViewIfNeeded();
  await drawerFits(page);
  await page.screenshot({ path: test.info().outputPath("quote.png") });
  await drawer.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(/quotationId=/, { timeout: 60_000 });
  const id = idFromUrl(page, "quotationId");
  await page.reload();
  await expect(transportOf(drawer).getByLabel("Transport amount")).toHaveValue(/^100/);
  await expect(drawer.getByText("₹1,232.00").first()).toBeVisible();
  expect(await taxCodeOf(goods)).toBe("GST5");

  const pdf = await pdfText(page, `/quotations/${id}/pdf`);
  expect(pdf).toContain("Transport charge");
  expect(pdf).toContain("9965");
  const approve = drawer.getByRole("button", { name: "Submit for approval" });
  if (await approve.isVisible()) {
    await approve.click();
    await drawer.getByRole("button", { name: "Approve margin" }).click({ timeout: 60_000 });
  }
  await drawer.getByRole("button", { name: "Send and copy link" }).click({ timeout: 60_000 });
  const link = drawer.getByText(/^\/quote\//);
  await expect(link).toBeVisible({ timeout: 60_000 });
  const { buyer, context } = await openPublic(browser, page, (await link.textContent())!.trim());
  const row = buyer.getByRole("row").filter({ hasText: "Transport charge" });
  await expect(row).toContainText("HSN/SAC 9965");
  await expect(row).toContainText("12%");
  await expect(row).toContainText("₹112.00");
  // Nothing meant for staff.
  await expect(buyer.locator("body")).not.toContainText(/Changed by hand|Same as goods|Set up|on the item/);
  await screenCheck(buyer);
  await buyer.getByLabel("Your name").fill("Asha Buyer");
  await buyer.getByRole("button", { name: "Confirm acceptance" }).click();
  await expect(buyer.getByText(/You accepted this quotation\./)).toBeVisible({ timeout: 30_000 });
  await context.close();

  await page.goto(`/quotations?quotationId=${id}`);
  await drawer.getByRole("button", { name: "Convert", exact: true }).click();
  const confirm = page.getByRole("dialog").last();
  await confirm.getByLabel("Create").selectOption("sales_order");
  await confirm.getByRole("button", { name: "Convert now" }).click();
  await expect(page.getByRole("link", { name: "Open order" })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("link", { name: "Open order" }).click();
  await page.waitForURL(/orderId=/, { timeout: 60_000 });
  await expect(transportOf(drawer).getByTestId("line-tax")).toHaveText("Tax GST12 · 12%", { timeout: 30_000 });
  for (const type of ["proforma", "tax_invoice"]) {
    await drawer.getByLabel("Document type").selectOption(type);
    await drawer.getByRole("button", { name: "Issue document" }).click();
    await expect(drawer.getByText(/ issued\.$/)).toBeVisible({ timeout: 30_000 });
    await page.reload();
  }
  const papers = await db((sql) => sql<{ id: string; t: string }[]>`select id, grand_total::numeric(14,2)::text as t from public.invoices where order_id = ${idFromUrl(page, "orderId")}`);
  expect(papers.map((p) => p.t)).toEqual(["1232.00", "1232.00"]);
  for (const p of papers) {
    const text = await pdfText(page, `/invoices/${p.id}/pdf?format=a4`);
    expect(text).toContain("Transport charge");
    expect(text).toContain("9965");
  }
});

test("delivery challan names the transport and its SAC", async ({ page }) => {
  await signIn(page, "ops", "/orders");
  await newOrder(page, goods, `Challan ${tag}`);
  const drawer = drawerOf(page);
  await transportOf(drawer).getByLabel("Transport amount").fill("50");
  await expect(transportOf(drawer).getByTestId("line-tax")).toBeVisible({ timeout: 30_000 });
  const orderId = await createOrder(page);
  await drawer.getByLabel("Document type").selectOption("delivery_challan");
  await drawer.getByRole("button", { name: "Issue document" }).click();
  await expect(drawer.getByText(/ issued\.$/)).toBeVisible({ timeout: 30_000 });
  await expect(transportOf(drawer).getByText("This order has a delivery challan, so transport cannot be changed.")).toBeVisible({ timeout: 30_000 });
  const [challan] = await db((sql) => sql<{ id: string }[]>`select id from public.invoices where order_id = ${orderId}`);
  const text = await pdfText(page, `/invoices/${challan!.id}/pdf?format=a4`);
  expect(text).toContain("Transport charge");
  expect(text).toContain("9965");
});

test("sales rep on a quotation: types the amount, cannot change GST", async ({ page }) => {
  await signIn(page, "sales", "/quotations?new=1");
  const drawer = drawerOf(page);
  await drawer.getByLabel("Buyer name").fill(`Rep ${tag}`);
  await pick(page, "Add product", goods);
  await transportOf(drawer).getByLabel("Transport amount").fill("75");
  await expect(transportOf(drawer).getByTestId("line-tax")).toContainText("Tax GST5 · 5%", { timeout: 30_000 });
  await expect(drawer.getByLabel("Tax code")).toHaveCount(0);
  await expect(drawer.getByLabel("Also save this GST on the item")).toHaveCount(0);
  await drawerFits(page);
  await drawer.getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(/quotationId=/, { timeout: 60_000 });
  await page.reload();
  await expect(transportOf(drawer).getByLabel("Transport amount")).toHaveValue(/^75/);
});

test("POS: the button adds transport and puts the cursor on its amount; GST changes without a reason", async ({ page }) => {
  await signIn(page, "admin", "/pos");
  await openTill(page);
  await scan(page, goods);
  await page.getByRole("button", { name: "Transport charge" }).click();
  await expect(page.getByLabel("Transport amount")).toBeFocused();
  await expect(page.getByText("Not on the bill until you type an amount.")).toBeVisible();
  await page.keyboard.type("100");
  await expect(page.getByText("₹1,155.00").first()).toBeVisible({ timeout: 30_000 });
  // Pressing it again goes back to the same line.
  await page.getByRole("button", { name: "Transport charge" }).click();
  await expect(page.getByLabel("Transport amount")).toHaveCount(1);
  await page.getByLabel("Tax code").first().selectOption("GST12");
  await expect(page.getByText("₹1,232.00").first()).toBeVisible({ timeout: 30_000 });
  // The cart discount is for the goods: 890 at 12% + 100 at 12%; at different rates a share on transport would show.
  await page.getByLabel("Tax code").last().selectOption("GST5");
  await page.getByLabel("Cart discount").fill("110");
  await expect(page.getByText("₹1,101.80").first()).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Cart discount").fill("0");
  await page.getByLabel("Tax code").last().selectOption({ label: "Same as goods" });
  await expect(page.getByText("₹1,232.00").first()).toBeVisible({ timeout: 30_000 });
  // Enter goes back to the scanner instead of leaving the next scan in the amount.
  await page.getByLabel("Transport amount").press("Enter");
  await expect(page.getByLabel("SKU or barcode")).toBeFocused();
  await screenCheck(page);
  await page.screenshot({ path: test.info().outputPath("pos.png"), fullPage: true });
  await page.getByRole("button", { name: "Checkout" }).click();
  const receipt = page.getByTestId("pos-receipt");
  await expect(receipt).toContainText("Transport charge", { timeout: 30_000 });
  await expect(receipt).toContainText("₹1,232.00");
  const href = await receipt.getByRole("link", { name: /PDF/ }).getAttribute("href");
  const text = await pdfText(page, href!.replace(/format=\w+/, "format=thermal"));
  expect(text).toContain("Transport charge");
  expect(text).toContain("HSN/SAC 9965");
  expect(await taxCodeOf(goods)).toBe("GST5");
});

test("POS: a sales rep types the transport amount, not the price of goods or the GST", async ({ page }) => {
  await signIn(page, "sales", "/pos");
  await openTill(page);
  await scan(page, goods);
  await expect(page.getByLabel("Price", { exact: true })).not.toBeEditable();
  await page.getByRole("button", { name: "Transport charge" }).click();
  // Left empty, it is not on the bill.
  await expect(page.getByText("₹1,050.00").first()).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Transport amount").fill("100");
  await expect(page.getByText("₹1,155.00").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Tax code")).toHaveCount(0);
  await screenCheck(page);
  await page.getByRole("button", { name: "Checkout" }).click();
  await expect(page.getByTestId("pos-receipt")).toContainText("₹1,155.00", { timeout: 30_000 });
});

test("purchase order and debit note start with the item's GST rate", async ({ page }) => {
  await signIn(page, "admin", "/procurement");
  await page.getByRole("button", { name: "New purchase order" }).click();
  const drawer = drawerOf(page);
  await drawer.getByLabel("Search SKU").fill(goods);
  await drawer.getByRole("option").filter({ hasText: goods }).click({ timeout: 30_000 });
  const rate = drawer.getByLabel(/^Tax/).first();
  await expect(rate).toHaveValue("5");
  await rate.fill("18");
  await expect(rate).toHaveValue("18");
  await drawerFits(page);

  await page.goto("/procurement/debit-notes?new=1");
  await drawer.getByLabel("Supplier", { exact: true }).selectOption({ label: supplier });
  await drawer.getByLabel("Add a product").fill(goods);
  await drawer.getByRole("option").filter({ hasText: goods }).click({ timeout: 30_000 });
  const noteRate = drawer.getByLabel(/^Tax/).first();
  await expect(noteRate).toHaveValue("5");
  await noteRate.fill("12");
  await expect(noteRate).toHaveValue("12");
  await drawerFits(page);
});

test("no GST rates yet: a link for managers, a notice for sales reps", async ({ page }) => {
  await writeConfig({ ...(await readConfig()), rates: {} });
  await signIn(page, "ops", "/orders");
  await newOrder(page, goods, `No rates ${tag}`);
  await expect(drawerOf(page).getByRole("link", { name: "Set up GST rates" }).first()).toHaveAttribute("href", "/settings/tax");
  await expect(drawerOf(page).getByLabel("Tax code")).toHaveCount(0);
  await drawerFits(page);
  await page.context().clearCookies();
  await signIn(page, "sales", "/pos");
  await expect(page.getByText("This workspace has no GST rates yet. Ask a Tenant Admin to set them up.")).toBeVisible();
  await screenCheck(page);
  await writeConfig({ ...(await readConfig()), rates: base.rates });
});
