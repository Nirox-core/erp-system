import type { Page } from "@playwright/test";
import postgres from "postgres";

import messages from "../../messages/en.json";

import { expect as baseExpect, screenCheck, signIn, test, waitForNetworkQuiet } from "./fixtures";

/**
 * Stage 3A: expiry-tracked product -> buying list -> draft PO -> receiving with batches (and the already-expired warning)
 * -> expiring stock -> FEFO order, POS refusal on expired-only stock, reallocation -> stock count with a stock_moved recount.
 * Runs against `next start` on desktop (1440) and mobile (390). Run with `--trace off` on the dev laptop.
 */
test.describe.configure({ mode: "serial", timeout: Number(process.env.E2E_TIMEOUT ?? 600_000) });
test.use({
  actionTimeout: 60_000,
  navigationTimeout: 90_000,
  screenshot: "only-on-failure",
  launchOptions: { args: ["--disable-gpu", "--disable-extensions", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=384"] },
});
const expect = baseExpect.configure({ timeout: 45_000 });

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
/** The supplier price: it may never reach warehouse staff. */
const PRICE = "73.37";
const NO_REPLY = messages.errors.noReply;
const REPLAYED = messages.catalog.idempotentReplay;
const MONEY = /73\.37|733\.7|supplierPrice|estimatedTotal/; // data fields and amounts; labels like "Line total" are in every page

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

async function switchUser(page: Page, key: Parameters<typeof signIn>[1], next?: string) {
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, key, next);
}
const dialog = (page: Page) => page.getByRole("dialog").last();

let today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const shown = (iso: string) => new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(iso));

let tag = "";
let milk = ""; // tracked, bought when ordered, made in the drawer
let stale = ""; // tracked, only ever has an expired batch
let supplier = "";
let warehouse = { id: "", code: "" };
let milkId = "";
let poId = "";
let countUrl = "";

const lots = () =>
  db(async (sql) => {
    const rows = await sql<{ s: string }[]>`
      select sb.batch_number || ':' || trim_scale(sb.available_qty) || '/' || trim_scale(sb.reserved_qty) as s
      from public.stock_batches sb join public.products p on p.id = sb.product_id where p.sku = ${milk} order by sb.expiry_date`;
    return rows.map((r) => r.s).join(" ");
  });

test.beforeAll(async ({}, info) => {
  tag = `${Date.now().toString(36).toUpperCase()}${info.project.name.startsWith("mobile") ? "M" : "D"}`;
  milk = `S3A-${tag}`;
  stale = `S3A-OLD-${tag}`;
  supplier = `Dairy ${tag}`;
  await db(async (sql) => {
    [{ today }] = await sql<{ today: string }[]>`select app.tenant_today(${TENANT_ONE}::uuid)::text as today`;
    [warehouse] = await sql<{ id: string; code: string }[]>`select id, code from public.warehouses where tenant_id = ${TENANT_ONE} order by code limit 1`;
    await sql`insert into public.suppliers (tenant_id, name, currency) values (${TENANT_ONE}, ${supplier}, 'INR')`;
    await sql`insert into public.products (tenant_id, sku, name, selling_price, track_expiry) values (${TENANT_ONE}, ${stale}, ${`Old stock ${tag}`}, 100, true)`;
  });
});

test("product settings: expiry tracking, warning days and buying mode; combos can't track expiry", async ({ page }) => {
  await signIn(page, "admin", "/catalog?new=1");
  const drawer = dialog(page);
  await drawer.getByLabel("This SKU is a bundle / kit").check();
  await expect(drawer.getByText("Combos hold no stock of their own.")).toBeVisible();
  await expect(drawer.getByLabel("Track batches and expiry dates")).toHaveCount(0);
  await drawer.getByLabel("This SKU is a bundle / kit").uncheck();

  await drawer.getByLabel("Track inventory for this SKU").uncheck();
  await expect(drawer.getByLabel("Track batches and expiry dates")).toBeDisabled();
  await drawer.getByLabel("Track inventory for this SKU").check();

  await drawer.getByLabel("Master SKU").fill(milk);
  await drawer.getByLabel("Product name").fill(`Fresh milk ${tag}`);
  await drawer.getByLabel("Selling price").fill("100");
  await drawer.getByLabel("Track batches and expiry dates").check();
  await drawer.getByLabel("How you buy it").selectOption("buy_when_ordered");
  await drawer.getByLabel("Warn this many days before expiry").fill("0");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(drawer.getByText("Enter a whole number from 1 to 365.")).toBeVisible();
  await drawer.getByLabel("Warn this many days before expiry").fill("10");
  await screenCheck(page);
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(/created=saved/);
  await expect(dialog(page).getByText("Expiry tracked")).toBeVisible();
  await expect(dialog(page).getByText("Buy when ordered", { exact: true }).first()).toBeVisible();

  milkId = new URL(page.url()).searchParams.get("productId")!;
  await db(async (sql) => {
    await sql`
      insert into public.supplier_products (tenant_id, supplier_id, product_id, supplier_sku, default_price, is_preferred)
      select ${TENANT_ONE}, s.id, ${milkId}, ${`SUP-${tag}`}, ${PRICE}, true from public.suppliers s where s.tenant_id = ${TENANT_ONE} and s.name = ${supplier}`;
  });
  await page.goto(`/catalog?q=${milk}`);
  await expect(page.getByRole("row").filter({ hasText: milk })).toContainText("Expiry tracked");
  await screenCheck(page);
});

test("buying list: demand from an order becomes a draft PO; warehouse is cost-blind; sales gets 403", async ({ page, consoleGuard }) => {
  await signIn(page, "admin", "/orders?new=1");
  const create = dialog(page);
  await create.getByLabel("Add SKU").fill(milk);
  await create.getByLabel("Add SKU").press("Enter");
  await expect(create.getByText(`${milk} · Fresh milk ${tag}`)).toBeVisible();
  await create.getByLabel("Quantity").fill("5");
  await create.getByLabel("Customer name").fill(`Waiting ${tag}`);
  await create.getByRole("button", { name: "Create order" }).click();
  await page.waitForURL(/orderId=/);

  await switchUser(page, "warehouse", "/procurement/buying-list");
  await expect(page.getByRole("heading", { level: 1, name: "Buying list" })).toBeVisible();
  const staffGroup = page.getByRole("article", { name: supplier });
  await expect(staffGroup).toContainText(milk);
  await expect(page.getByRole("button", { name: "Create draft PO" })).toHaveCount(0);
  await screenCheck(page);
  const html = await (await page.request.get("/procurement/buying-list")).text();
  expect(html.includes(milk)).toBe(true);
  expect(html.match(MONEY)).toBeNull();

  consoleGuard.allow(/403/);
  await switchUser(page, "sales");
  await expect(page.locator('a[href="/procurement/buying-list"], a[href="/inventory/counts"]')).toHaveCount(0);
  for (const path of ["/procurement/buying-list", "/inventory/counts"]) {
    expect((await page.goto(path))!.status()).toBe(403);
  }
  await switchUser(page, "viewer");
  for (const path of ["/procurement/buying-list", "/inventory/counts"]) {
    expect((await page.goto(path))!.status()).toBe(403);
  }

  await switchUser(page, "admin", "/procurement/buying-list");
  await expect(page.getByRole("heading", { level: 2, name: "Buy for open orders" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Restock" })).toBeVisible();
  const group = page.getByRole("article", { name: supplier });
  await expect(group).toContainText(PRICE);
  await expect(group.getByLabel(`Order quantity for ${milk}`)).toHaveValue("5");
  await screenCheck(page);

  // Someone else drafts the same demand first: this tab is told to refresh, and nothing is created twice.
  await group.getByLabel(`Order quantity for ${milk}`).fill("10");
  await group.getByRole("button", { name: "Create draft PO" }).click();
  await page.getByRole("link", { name: /^Open / }).click();
  await page.waitForURL(/poId=/);
  poId = new URL(page.url()).searchParams.get("poId")!;
  await expect(dialog(page)).toContainText(milk);
  await dialog(page).getByRole("button", { name: "Send to supplier" }).click();
  await expect(dialog(page).getByRole("button", { name: "Receive goods" })).toBeVisible();
});

test("a stale buying list asks for a refresh instead of drafting twice", async ({ page, context }) => {
  await db(async (sql) => {
    await sql`update public.products set replenishment_mode = 'keep_in_stock', reorder_point = 50 where id = ${milkId}`;
  });
  await signIn(page, "admin", "/procurement/buying-list");
  const other = await context.newPage();
  await other.goto("/procurement/buying-list");
  const group = page.getByRole("article", { name: supplier });
  await expect(group.getByLabel(`Order quantity for ${milk}`)).toHaveValue("40");
  await expect(other.getByRole("article", { name: supplier })).toBeVisible();
  await group.getByRole("button", { name: "Create draft PO" }).click();
  await expect(page.getByRole("link", { name: /^Open / })).toBeVisible();
  await expect(group).toHaveCount(0);

  const late = other.getByRole("article", { name: supplier });
  await late.getByRole("button", { name: "Create draft PO" }).click();
  await expect(late.getByText("The buying list changed since you opened it")).toBeVisible();
  await late.getByRole("button", { name: "Refresh list" }).click();
  await expect(late).toHaveCount(0);
  await other.close();
  await db(async (sql) => {
    await sql`update public.products set replenishment_mode = 'buy_when_ordered', reorder_point = 0 where id = ${milkId}`;
  });
});

test("receiving: two batches, and a clear warning for a date in the past", async ({ page }) => {
  await signIn(page, "warehouse", `/procurement?poId=${poId}`);
  const drawer = dialog(page);
  await expect(drawer.getByLabel("Batch number")).toHaveCount(0);
  await drawer.getByLabel("Quantity to receive").fill("10");
  const one = drawer.getByRole("group", { name: "Batch 1" });
  await one.getByLabel("Batch number").fill("LATE");
  await one.getByLabel("Expiry date").fill(day(-3));
  await expect(one.getByText(`This batch expired on ${shown(day(-3))}.`)).toBeVisible();
  await screenCheck(page);
  await one.getByLabel("Expiry date").fill(day(40));
  await expect(one.getByText("This batch expired on")).toHaveCount(0);
  await one.getByLabel("Manufacturing date (optional)").fill(day(50));
  await one.getByLabel("Batch quantity").fill("6");
  await drawer.getByRole("button", { name: "Add batch" }).click();
  const two = drawer.getByRole("group", { name: "Batch 2" });
  await two.getByLabel("Batch number").fill("SOON");
  await two.getByLabel("Expiry date").fill(day(5));
  await two.getByLabel("Batch quantity").fill("3");
  await expect(drawer.getByText("9 of 10 units in batches")).toBeVisible();
  await drawer.getByRole("button", { name: "Confirm receipt" }).click();
  await expect(drawer.getByText("The manufacturing date is after the expiry date.")).toBeVisible();
  await one.getByLabel("Manufacturing date (optional)").fill("");
  await drawer.getByRole("button", { name: "Confirm receipt" }).click();
  await expect(drawer.getByText("The batch quantities must add up to the total quantity.")).toBeVisible();
  await two.getByLabel("Batch quantity").fill("4");
  await drawer.getByRole("button", { name: "Confirm receipt" }).click();
  await expect(drawer.getByText(/^Receipt .* posted\.$/)).toBeVisible();
  expect(await lots()).toMatch(/^SOON:4\/0 LATE:6\/0$/);
  expect((await page.content()).match(MONEY)).toBeNull();
});

test("expired stock is shown apart from available, in the grid, the drawer and Expiring stock", async ({ page, consoleGuard }) => {
  await signIn(page, "admin", `/catalog?productId=${milkId}`);
  const drawer = page.getByRole("dialog").first();
  await expect(drawer.getByLabel("Track batches and expiry dates")).toBeDisabled();
  await expect(drawer.getByText("This can't change while the product has stock.")).toBeVisible();
  await drawer.getByRole("tab", { name: "Inventory" }).click();
  await drawer.getByRole("button", { name: `Adjust ${warehouse.code}` }).click();
  const sheet = dialog(page);
  await sheet.getByLabel("Movement").selectOption("receipt");
  await sheet.getByLabel("Quantity change").fill("3");
  await sheet.getByLabel("Batch number").fill("PAST");
  await sheet.getByLabel("Expiry date").fill(day(-3));
  await expect(sheet.getByText("will not become available to sell")).toBeVisible();
  // The server books it, but the reply gets lost: the form stays, and trying again doesn't book it twice (3 units below).
  consoleGuard.allow(/net::ERR_FAILED|\[action\] no answer/);
  let lost = false;
  await page.route("**/catalog**", async (route) => {
    if (lost || route.request().method() !== "POST") return route.fallback();
    lost = true;
    await route.fetch();
    await route.abort();
  });
  await sheet.getByRole("button", { name: "Apply" }).click();
  await expect(sheet.getByRole("alert").filter({ hasText: NO_REPLY })).toBeVisible();
  await expect(sheet.getByLabel("Batch number")).toHaveValue("PAST");
  await sheet.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText(REPLAYED)).toBeVisible();
  await page.unroute("**/catalog**");
  await expect(page.getByRole("dialog")).toHaveCount(1);

  const batches = drawer.getByRole("region", { name: "Batches" });
  await expect(batches.getByRole("listitem").filter({ hasText: "PAST" })).toContainText("Expired 3 days ago");
  await expect(batches.getByRole("listitem").filter({ hasText: "SOON" })).toContainText("5 days left");
  await expect(batches.getByRole("listitem").filter({ hasText: "SOON" })).toContainText("Ships first");
  await expect(batches.getByRole("listitem").filter({ hasText: "LATE" })).toContainText("Fresh");
  await screenCheck(page);

  await page.goto(`/inventory?q=${milk}&warehouseId=${warehouse.id}`);
  const row = page.getByRole("row").filter({ hasText: milk });
  await expect(row.getByRole("cell").nth(3)).toHaveText("10");
  await expect(row.getByRole("cell").nth(4)).toHaveText("3");
  await screenCheck(page);

  // One damaged unit and back, named by batch.
  await row.getByRole("button", { name: "Adjust" }).click();
  await dialog(page).getByRole("button", { name: "Move to or from damaged" }).click();
  await dialog(page).getByLabel("Qty", { exact: true }).fill("1");
  await dialog(page).getByLabel("Batch", { exact: true }).selectOption({ label: `PAST · expired ${shown(day(-3))} · 3` });
  await dialog(page).getByLabel("Reason").fill("Leaking");
  await screenCheck(page);
  await dialog(page).getByRole("button", { name: "Move stock" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row.getByRole("cell").nth(4)).toHaveText("2");

  // Everyone who sees stock sees this list, without any cost in it.
  await switchUser(page, "sales", `/inventory?expiry=expired&q=${milk}`);
  await expect(page.getByRole("heading", { level: 1, name: "Expiring stock" })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "PAST" })).toContainText("Expired 3 days ago");
  await page.getByRole("link", { name: /^Expiring soon/ }).click();
  await expect(page.getByRole("row").filter({ hasText: "SOON" })).toContainText("5 days left");
  await expect(page.getByRole("row").filter({ hasText: "LATE" })).toHaveCount(0);
  await screenCheck(page);
  expect((await page.content()).match(MONEY)).toBeNull();
});

test("FEFO: the order takes the earliest batch; an expired reservation is reallocated by a manager", async ({ page }) => {
  await signIn(page, "admin", "/orders?new=1");
  const create = dialog(page);
  await create.getByLabel("Add SKU").fill(milk);
  await create.getByLabel("Add SKU").press("Enter");
  await expect(create.getByText(`${milk} · Fresh milk ${tag}`)).toBeVisible();
  await create.getByLabel("Quantity").fill("5");
  await create.getByLabel("Customer name").fill(`Batch buyer ${tag}`);
  await create.getByLabel("Confirm and reserve stock").check();
  await create.getByRole("button", { name: "Create order" }).click();
  await page.waitForURL(/orderId=/);
  const orderUrl = page.url();
  const batches = page.getByRole("region", { name: "Batches on this order" });
  await expect(batches.getByRole("listitem").filter({ hasText: "SOON" })).toContainText("Reserved 4");
  await expect(batches.getByRole("listitem").filter({ hasText: "LATE" })).toContainText("Reserved 1");
  await expect(page.getByRole("button", { name: "Reallocate batches" })).toHaveCount(0);
  await screenCheck(page);

  await db(async (sql) => {
    await sql`update public.stock_batches set expiry_date = ${day(-1)}::date where product_id = ${milkId} and batch_number = 'SOON'`;
  });
  await switchUser(page, "warehouse", orderUrl.replace(/^https?:\/\/[^/]+/, ""));
  await expect(page.getByText("Ask an admin or operations manager to reallocate it.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Reallocate batches" })).toHaveCount(0);

  await switchUser(page, "ops", orderUrl.replace(/^https?:\/\/[^/]+/, ""));
  await dialog(page).getByLabel("Move to").selectOption("packed");
  await dialog(page).getByRole("button", { name: "Update status" }).click();
  await dialog(page).getByLabel("Move to").selectOption("shipped");
  await dialog(page).getByRole("button", { name: "Update status" }).click();
  await expect(dialog(page).getByText("A batch reserved for this order has expired.")).toBeVisible();
  await screenCheck(page);
  await page.getByRole("button", { name: "Reallocate batches" }).click();
  await expect(page.getByRole("button", { name: "Reallocate batches" })).toHaveCount(0);
  await expect(batches.getByRole("listitem")).toHaveCount(1);
  await expect(batches.getByRole("listitem")).toContainText("Reserved 5");
  expect(await lots()).toBe("PAST:2/0 SOON:4/0 LATE:1/5");
});

test("POS refuses a product that only has expired units, in plain words", async ({ page }) => {
  await signIn(page, "admin", `/catalog?q=${stale}`);
  await page.getByRole("button", { name: stale, exact: true }).click();
  await page.getByRole("dialog").first().getByRole("tab", { name: "Inventory" }).click();
  await page.getByRole("dialog").first().getByRole("button", { name: `Adjust ${warehouse.code}` }).click();
  const sheet = dialog(page);
  await sheet.getByLabel("Movement").selectOption("receipt");
  await sheet.getByLabel("Quantity change").fill("5");
  await sheet.getByLabel("Batch number").fill("GONE");
  await sheet.getByLabel("Expiry date").fill(day(-1));
  await sheet.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(1);

  await page.goto("/pos");
  const code = `S3-${tag}`.slice(0, 20);
  const register = page.locator("form").filter({ has: page.getByRole("button", { name: "New register" }) });
  await register.getByLabel("Code", { exact: true }).fill(code);
  await register.getByLabel("Name", { exact: true }).fill("Expiry till");
  await page.getByRole("button", { name: "New register" }).click();
  await expect(page.getByText("Register created.")).toBeVisible();
  await page.getByLabel("Register", { exact: true }).selectOption({ label: `${code} — Expiry till` });
  await page.getByRole("button", { name: "Open session" }).click();
  await expect(page.getByText(/^Session open ·/)).toBeVisible();
  await page.getByLabel("SKU or barcode").fill(stale);
  await page.getByLabel("SKU or barcode").press("Enter");
  await expect(page.getByLabel("Quantity", { exact: true })).toHaveValue("1");
  await expect(page.getByRole("button", { name: "Checkout" })).toBeEnabled();
  await page.getByRole("button", { name: "Checkout" }).click();
  await expect(page.getByText("Only expired units are left here, and those can't be sold.").first()).toBeVisible();
  await screenCheck(page);
});

test("stock count: warehouse counts batches and submits, but can't approve", async ({ page }) => {
  await signIn(page, "warehouse", "/inventory/counts");
  await page.getByRole("button", { name: "New stock count" }).click();
  const sheet = dialog(page);
  await sheet.getByLabel("Location").selectOption(warehouse.id);
  for (const sku of [milk, stale]) {
    await sheet.getByLabel("Only these products (optional)").fill(sku);
    await sheet.getByLabel("Only these products (optional)").press("Enter");
    await expect(sheet.getByRole("button", { name: `Remove ${sku}` })).toBeVisible();
  }
  await screenCheck(page);
  await sheet.getByRole("button", { name: "Start count" }).click();
  await page.waitForURL(/\/inventory\/counts\/[0-9a-f-]{36}$/);
  countUrl = new URL(page.url()).pathname;

  // LATE 6 (1 free + 5 reserved): one more was found. SOON 4: one is missing. PAST 2 and GONE 5 match.
  await page.getByLabel(`Counted quantity for ${milk} LATE`).fill("7");
  await expect(page.getByRole("listitem").filter({ hasText: "LATE" })).toContainText("+1");
  await page.getByLabel(`Counted quantity for ${milk} SOON`).fill("3");
  await page.getByLabel(`Reason for ${milk} SOON`).fill("One broken");
  await expect(page.getByRole("listitem").filter({ hasText: "SOON" })).toContainText("-1");
  await expect(page.getByText("2 unsaved lines")).toBeVisible();
  await page.getByRole("button", { name: "Save progress" }).click();
  await expect(page.getByText("Progress saved.")).toBeVisible();
  await expect(page.getByText(/unsaved line/)).toHaveCount(0);
  await screenCheck(page);

  await page.getByRole("button", { name: "Submit for approval" }).click();
  await expect(dialog(page)).toContainText("2 lines are not counted.");
  await dialog(page).getByRole("button", { name: "Back" }).click();
  await page.getByLabel(`Counted quantity for ${milk} PAST`).fill("2");
  await page.getByLabel(`Counted quantity for ${stale} GONE`).fill("5");
  await page.getByRole("button", { name: "Submit for approval" }).click();
  await expect(page.getByText("Sent for approval.")).toBeVisible();
  await expect(page.getByText("Waiting for approval", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve & post" })).toHaveCount(0);
  await screenCheck(page);
  expect((await page.content()).match(MONEY)).toBeNull();
  await page.goto("/inventory/counts");
  await expect(page.locator(`a[href="${countUrl}"]`)).toBeVisible();
  await screenCheck(page);
});

test("approval finds moved stock, the line is recounted, then posting keeps ledger and batches equal", async ({ page }) => {
  await signIn(page, "admin", `/inventory?q=${milk}&warehouseId=${warehouse.id}`);
  const row = page.getByRole("row").filter({ hasText: milk });
  await row.getByRole("button", { name: "Adjust" }).click();
  await dialog(page).getByLabel("Quantity change").fill("-1");
  await dialog(page).getByLabel("Batch", { exact: true }).selectOption({ label: `LATE · expires ${shown(day(40))} · 1` });
  await dialog(page).getByLabel("Reason").fill("Sample");

  // The count page is already open when the stock moves, so the refusal comes from the server.
  const counting = await page.context().newPage();
  await counting.goto(countUrl);
  await expect(counting.getByRole("button", { name: "Approve & post" })).toBeVisible();
  await dialog(page).getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.close();

  await counting.getByRole("button", { name: "Approve & post" }).click();
  await counting.getByRole("button", { name: "Post to stock" }).click();
  await expect(counting.getByText("Stock changed after these lines were counted, so nothing was posted.")).toBeVisible();
  const moved = counting.getByRole("listitem").filter({ hasText: "LATE" });
  await expect(moved).toContainText("Stock changed. Count this line again.");
  await expect(counting.getByLabel(`Counted quantity for ${milk} SOON`)).toHaveCount(0);
  await waitForNetworkQuiet(counting);
  await screenCheck(counting);

  await counting.getByLabel(`Counted quantity for ${milk} LATE`).fill("6");
  await expect(moved).toContainText("+1");
  await expect(moved).not.toContainText("Count this line again");
  await counting.getByRole("button", { name: "Submit for approval" }).click();
  await expect(counting.getByText("Sent for approval.")).toBeVisible();
  await counting.getByLabel("Show", { exact: true }).selectOption("all");
  await expect(counting.getByRole("listitem").filter({ hasText: "LATE" })).toContainText("+1");
  await counting.getByRole("button", { name: "Approve & post" }).click();
  await expect(counting.getByRole("dialog")).toContainText("2 lines will be adjusted: 1 units added, 1 units removed.");
  await counting.getByRole("button", { name: "Post to stock" }).click();
  await expect(counting.getByText(/^Posted, including lines you counted yourself\./)).toBeVisible();
  await expect(counting.getByRole("button", { name: "Cancel count" })).toHaveCount(0);
  await screenCheck(counting);

  expect(await lots()).toBe("PAST:2/0 SOON:3/0 LATE:1/5");
  const off = await db(
    (sql) => sql`
      select b.product_id from public.stock_balances b join public.products p on p.id = b.product_id
      where p.sku in (${milk}, ${stale})
        and (b.available <> (select coalesce(sum(l.quantity_delta), 0) from public.stock_ledger l where l.product_id = b.product_id and l.warehouse_id = b.warehouse_id and l.bucket = 'available')
          or b.available <> (select coalesce(sum(s.available_qty), 0) from public.stock_batches s where s.product_id = b.product_id and s.warehouse_id = b.warehouse_id)
          or b.reserved <> (select coalesce(sum(s.reserved_qty), 0) from public.stock_batches s where s.product_id = b.product_id and s.warehouse_id = b.warehouse_id))`
  );
  expect(off).toHaveLength(0);

  await counting.goto(`/inventory/ledger?productId=${milkId}`);
  await expect(counting.getByRole("row").filter({ hasText: "SOON" }).first()).toContainText(`Expires ${shown(day(-1))}`);
  await screenCheck(counting);
});

test("transfer names its batches, and a parcel with a damaged unit asks for them on arrival", async ({ page }) => {
  await db(async (sql) => {
    await sql`
      insert into public.warehouses (tenant_id, code, name) values (${TENANT_ONE}, ${`Z${tag}`.slice(0, 20)}, ${`Transfer ${tag}`})`;
  });
  await signIn(page, "warehouse", `/inventory?q=${milk}&warehouseId=${warehouse.id}`);
  await page.getByRole("row").filter({ hasText: milk }).getByRole("button", { name: "Transfer" }).click();
  await dialog(page).getByLabel("To", { exact: true }).selectOption({ label: `${`Z${tag}`.slice(0, 20)} — Transfer ${tag}` });
  await dialog(page).getByLabel("Qty", { exact: true }).fill("4");
  await dialog(page).getByLabel("Choose the batches myself").check();
  const one = dialog(page).getByRole("group", { name: "Batch 1" });
  await one.getByLabel("Batch", { exact: true }).selectOption({ label: `SOON · expired ${shown(day(-1))} · 3` });
  await one.getByLabel("Batch quantity").fill("3");
  await dialog(page).getByRole("button", { name: "Add batch" }).click();
  const two = dialog(page).getByRole("group", { name: "Batch 2" });
  await two.getByLabel("Batch", { exact: true }).selectOption({ label: `LATE · expires ${shown(day(40))} · 1` });
  await two.getByLabel("Batch quantity").fill("1");
  await screenCheck(page);
  await dialog(page).getByRole("button", { name: "Dispatch transfer" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await expect(page.getByText(`SOON · expired`).or(page.getByText(/^SOON · expires/)).first()).toBeVisible();
  await page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Receive transfer" }) }).filter({ hasText: milk }).getByRole("button", { name: "Receive transfer" }).click();
  await dialog(page).getByLabel("Damaged quantity").fill("1");
  const arrived = dialog(page).getByRole("group", { name: "Batch 1" });
  await arrived.getByLabel("Batch quantity").fill("2");
  await dialog(page).getByRole("button", { name: "Add batch" }).click();
  const broken = dialog(page).getByRole("group", { name: "Batch 3" });
  await broken.getByLabel("Batch", { exact: true }).selectOption({ index: 1 });
  await broken.getByLabel("Batch quantity").fill("1");
  await broken.getByLabel("Condition").selectOption("damaged");
  await expect(dialog(page).getByText("4 of 4 units in batches")).toBeVisible();
  await screenCheck(page);
  await dialog(page).getByRole("button", { name: "Confirm receipt" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect
    .poll(() =>
      db(async (sql) => {
        const [r] = await sql<{ s: string }[]>`
          select trim_scale(b.available) || '/' || trim_scale(b.damaged) as s from public.stock_balances b join public.warehouses w on w.id = b.warehouse_id
          where b.product_id = ${milkId} and w.code = ${`Z${tag}`.slice(0, 20)}`;
        return r?.s;
      })
    )
    .toBe("3/1");
});
