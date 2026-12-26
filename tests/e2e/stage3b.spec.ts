import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect as baseExpect, screenCheck, signIn, test } from "./fixtures";

/**
 * Stage 3B: order CSV with a mistake -> corrected file -> orders with reserved stock -> combined pick list with the reserved
 * batches (and its PDF) -> packing scan that refuses wrong items and batches -> packed.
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
/** Selling price 137.77, cost 41.29: neither the amounts nor the data fields may reach the picking and packing screens. */
const MONEY = /137\.77|275\.54|413\.31|41\.29|(?:cost|unit|selling)Price\\?":\s*\\?"?\d|lineTotal\\?":\s*\\?"?\d|₹\s?\d/; // a field with a number: the labels are in every page
const HEADER = "order_ref,order_date,customer_name,customer_phone,shipping_address,city,state,postal_code,payment_type,sku,quantity,unit_price,discount";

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
const csv = (name: string, lines: string[]) => ({ name, mimeType: "text/csv", buffer: Buffer.from(lines.join("\n")) });

let today = "";
const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

let tag = "";
let milk = ""; // expiry tracked: batch EARLY 2 units, batch LATER 10 units
let box = ""; // plain, with a barcode
let kit = ""; // combo: 1 milk + 2 boxes
let store = "";
let barcode = "";
let warehouse = { id: "", code: "" };
let big = { id: "", number: "" }; // 3 milk + 1 box
let combo = { id: "", number: "" }; // 1 combo
let listUrl = "";

const batchState = () =>
  db(async (sql) => {
    const rows = await sql<{ s: string }[]>`
      select sb.batch_number || ':' || trim_scale(sb.available_qty) || '/' || trim_scale(sb.reserved_qty) as s
      from public.stock_batches sb join public.products p on p.id = sb.product_id where p.sku = ${milk} order by sb.expiry_date`;
    return rows.map((r) => r.s).join(" ");
  });
const orderByRef = (ref: string) =>
  db(async (sql) => {
    const rows = await sql<{ id: string; number: string; status: string }[]>`
      select id, order_number as number, status::text as status from public.orders where tenant_id = ${TENANT_ONE} and (store_order_ref = ${ref} or external_order_id = ${ref})`;
    return rows[0] ?? null;
  });

/** No amount in what the server sent and none on the screen. */
async function expectNoMoney(page: Page) {
  const html = await (await page.request.get(page.url())).text();
  expect(html.match(MONEY)).toBeNull();
  expect((await page.locator("body").innerText()).match(MONEY)).toBeNull();
}
async function scan(page: Page, code: string) {
  const field = page.locator("#pack-scan");
  await field.fill(code);
  await field.press("Enter");
}

test.beforeAll(async ({}, info) => {
  tag = `${Date.now().toString(36).toUpperCase()}${info.project.name.startsWith("mobile") ? "M" : "D"}`;
  [milk, box, kit, store, barcode] = [`S3B-MILK-${tag}`, `S3B-BOX-${tag}`, `S3B-KIT-${tag}`, `Upload shop ${tag}`, `BC${tag}`];
  await db(async (sql) => {
    [{ today }] = await sql<{ today: string }[]>`select app.tenant_today(${TENANT_ONE}::uuid)::text as today`;
    [warehouse] = await sql<{ id: string; code: string }[]>`select id, code from public.warehouses where tenant_id = ${TENANT_ONE} order by code limit 1`;
    // Two stores: a single one would be chosen already.
    await sql`insert into public.manual_stores (tenant_id, name) values (${TENANT_ONE}, ${store}), (${TENANT_ONE}, ${`Other ${store}`})`;
  });
});

test("products for the orders: two batches, a barcode and a combo", async ({ page }) => {
  await signIn(page, "admin", "/catalog");
  await page.getByRole("button", { name: "Import CSV" }).click();
  await dialog(page).getByLabel(/CSV file/).setInputFiles(
    csv("catalog.csv", [
      "sku,name,barcode,cost_price,selling_price,warehouse_code,stock_qty,bundle_items,batch_number,expiry_date",
      `${milk},Milk ${tag},,41.29,137.77,${warehouse.code},2,,EARLY,${day(10)}`,
      `${milk},Milk ${tag},,41.29,137.77,${warehouse.code},10,,LATER,${day(40)}`,
      `${box},Gift box ${tag},${barcode},41.29,137.77,${warehouse.code},20,,,`,
      `${kit},Milk kit ${tag},,,137.77,,,${milk}:1|${box}:2,,`,
    ])
  );
  await dialog(page).getByRole("button", { name: "Run dry-run preview" }).click();
  await dialog(page).getByRole("button", { name: "Confirm import" }).click();
  await expect(dialog(page).getByText(/Import complete/)).toBeVisible({ timeout: 90_000 });
  expect(await batchState()).toBe("EARLY:2/0 LATER:10/0");
});

test("order CSV: sample, a refused file with the exact row, then the corrected file with reserved stock", async ({ page }) => {
  await signIn(page, "admin", "/orders");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const drawer = dialog(page);
  await expect(drawer.getByRole("button", { name: "Check file" })).toBeDisabled();
  await expect(drawer.getByText("Choose the store these orders were sold on.")).toBeVisible();
  const download = page.waitForEvent("download");
  await drawer.getByRole("link", { name: "Download sample CSV" }).click();
  expect((await download).suggestedFilename()).toMatch(/\.csv$/);
  const sample = await page.request.get("/orders/import/sample?preset=generic");
  expect((await sample.text()).replace(/^\uFEFF/, "").split(/\r?\n/)[0]).toBe(HEADER);
  await screenCheck(page);

  // Flipkart: the second row has a SKU that doesn't exist. Nothing is saved, also not the good order.
  const [fkGood, fkBad] = [`OD${tag}1`, `OD${tag}2`];
  await drawer.getByLabel("File from").selectOption("flipkart");
  await drawer.getByLabel("Ships from").selectOption(warehouse.id);
  await drawer.getByLabel("CSV file").setInputFiles(
    csv("flipkart.csv", ["Order Id,SKU,Quantity,Selling Price Per Item,State", `${fkGood},${box},1,137.77,Maharashtra`, `${fkBad},NOPE-${tag},1,137.77,Maharashtra`])
  );
  await drawer.getByRole("button", { name: "Check file" }).click();
  await expect(drawer.getByText("Fix 1 problem in the file, then check it again. Nothing was saved.")).toBeVisible();
  const problems = drawer.getByRole("region", { name: "Problems" });
  await expect(problems.getByRole("listitem")).toHaveCount(1);
  await expect(problems).toContainText("Row 3 · SKU");
  await expect(problems).toContainText("No product has this SKU.");
  await expect(drawer.getByRole("button", { name: /^Import \d+ orders?$/ })).toBeDisabled();
  await screenCheck(page);
  expect(await orderByRef(fkGood)).toBeNull();

  // My Stores: two orders in three rows.
  const [refBig, refCombo] = [`WEB-${tag}-1`, `WEB-${tag}-2`];
  const row = (ref: string, sku: string, quantity: number) => `${ref},${today},Buyer ${tag},+91 98000 00000,12 Hill Road,Pune,Maharashtra,411001,prepaid,${sku},${quantity},137.77,0`;
  await drawer.getByRole("button", { name: "Change file" }).click();
  await drawer.getByLabel("File from").selectOption("generic");
  await drawer.getByLabel("Store", { exact: true }).selectOption({ label: store });
  await expect(drawer.getByLabel("Confirm the orders and reserve stock")).toBeChecked();
  await drawer.getByLabel("CSV file").setInputFiles(csv("web.csv", [HEADER, row(refBig, milk, 3), row(refBig, box, 1), row(refCombo, kit, 1)]));
  await drawer.getByRole("button", { name: "Check file" }).click();
  await expect(drawer.getByText("2 orders are ready to import.")).toBeVisible();
  await expect(drawer.getByRole("region", { name: "Orders in the file" })).toContainText(refBig);
  expect(await orderByRef(refBig)).toBeNull();
  await screenCheck(page);
  await drawer.getByRole("button", { name: "Import 2 orders" }).click();
  await expect(drawer.getByText("2 orders imported.")).toBeVisible();
  await screenCheck(page);

  const [a, b] = [await orderByRef(refBig), await orderByRef(refCombo)];
  expect([a?.status, b?.status]).toEqual(["confirmed", "confirmed"]);
  [big, combo] = [a!, b!];
  expect(await batchState()).toBe("EARLY:0/2 LATER:8/2");

  await drawer.getByRole("link", { name: new RegExp(big.number) }).click();
  await page.waitForURL(/orderId=/);
  await expect(page.getByRole("region", { name: "Batches on this order" }).getByRole("listitem").filter({ hasText: "EARLY" })).toContainText("Reserved 2");
  await page.goto(`/orders?q=${tag}`);
  await expect(page.getByRole("link", { name: `Scan & Pack ${big.number}` })).toBeVisible();
  await expect(page.getByRole("link", { name: `Scan & Pack ${combo.number}` })).toBeVisible();
  await screenCheck(page);

  // The same file again: the order numbers exist, so nothing can be added twice.
  await page.getByRole("button", { name: "Import CSV" }).click();
  await dialog(page).getByLabel("Store", { exact: true }).selectOption({ label: store });
  await dialog(page).getByLabel("CSV file").setInputFiles(csv("web.csv", [HEADER, row(refCombo, kit, 1)]));
  await dialog(page).getByRole("button", { name: "Check file" }).click();
  await expect(dialog(page).getByText("An order with this number already exists.")).toBeVisible();
  await expect(dialog(page).getByRole("link", { name: `Open ${combo.number}` })).toBeVisible();
});

test("only admins and operations managers see the order upload", async ({ page }) => {
  for (const [i, who] of (["warehouse", "sales", "viewer"] as const).entries()) {
    if (i === 0) await signIn(page, who, "/orders");
    else await switchUser(page, who, "/orders");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Import CSV" })).toHaveCount(0);
  }
  await switchUser(page, "ops", "/orders");
  await expect(page.getByRole("button", { name: "Import CSV" })).toBeVisible();
});

test("combined pick list: reserved batches in one walk, no prices, a PDF, and one open list per order", async ({ page }) => {
  await signIn(page, "warehouse", `/orders?q=${tag}`);
  await page.getByLabel(`Select ${big.number}`).check();
  await page.getByLabel(`Select ${combo.number}`).check();
  await page.getByRole("button", { name: "Combined pick list" }).click();
  await expect(dialog(page).getByText("2 orders selected")).toBeVisible();
  await screenCheck(page);
  await dialog(page).getByRole("button", { name: "Create pick list" }).click();
  await page.waitForURL(/\/logistics\/pick-lists\/[0-9a-f-]{36}$/);
  listUrl = new URL(page.url()).pathname;

  // 3 + 1 milk by batch, 1 + 2 boxes; the combo itself is never on the list.
  const items = page.getByRole("region", { name: "Items to pick" });
  await expect(items.getByRole("row").filter({ hasText: "EARLY" }).getByRole("cell").nth(2)).toHaveText(/^2 /);
  await expect(items.getByRole("row").filter({ hasText: "LATER" }).getByRole("cell").nth(2)).toHaveText(/^2 /);
  await expect(items.getByRole("row").filter({ hasText: box }).getByRole("cell").nth(2)).toHaveText(/^3 /);
  await expect(items.getByRole("row")).toHaveCount(4);
  await expect(items).not.toContainText(kit);
  await expectNoMoney(page);
  await screenCheck(page);

  const link = page.getByRole("link", { name: "Print / Download PDF" });
  const pdf = await page.request.get((await link.getAttribute("href"))!);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("application/pdf");
  expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");
  const listId = listUrl.split("/").pop()!;
  const logged = await db((sql) => sql`select 1 from public.audit_logs where tenant_id = ${TENANT_ONE} and action = 'document.opened' and entity_id = ${listId}`);
  expect(logged).toHaveLength(1);

  // A second list with the same order is refused, and the order is named.
  await page.goto(`/orders?q=${tag}`);
  await page.getByLabel(`Select ${big.number}`).check();
  await page.getByRole("button", { name: "Combined pick list" }).click();
  await dialog(page).getByRole("button", { name: "Create pick list" }).click();
  const refusal = dialog(page).getByRole("alert");
  await expect(refusal).toContainText("These orders are in the way:");
  await expect(refusal).toContainText(`${big.number} · Already on an open pick list`);
  await screenCheck(page);

  await page.goto("/logistics/pick-lists");
  await expect(page.locator(`a[href="${listUrl}"]`).first()).toBeVisible();
  await expectNoMoney(page);
  await screenCheck(page);
  await page.getByRole("button", { name: "New pick list" }).click();
  await expect(dialog(page).getByLabel("Ships from")).toBeVisible();
  await expect(dialog(page).getByText(big.number)).toHaveCount(0);
});

test("packing from the order: wrong item and wrong batch are blocked, the right ones pack it", async ({ page }) => {
  await signIn(page, "warehouse", `/orders?q=${tag}`);
  await page.getByRole("link", { name: `Scan & Pack ${combo.number}` }).click();
  await page.waitForURL(/\/logistics\/packing\?order=/);
  await expect(page.getByRole("heading", { level: 2, name: combo.number })).toBeVisible();
  const items = page.getByRole("region", { name: "Items to scan" });
  const complete = page.getByRole("button", { name: "Complete packing" });
  await expect(complete).toBeDisabled();
  await expectNoMoney(page);
  await screenCheck(page);

  await scan(page, `WRONG-${tag}`);
  await expect(page.getByRole("alert").filter({ hasText: "This item isn't part of the order." })).toContainText(`WRONG-${tag}`);
  await expect(items.getByText("0 / 1", { exact: true })).toBeVisible();
  await expect(items.getByText("0 / 2", { exact: true })).toBeVisible();

  await scan(page, milk);
  await expect(page.getByLabel(`Scan the batch of ${milk}`)).toBeFocused();
  await scan(page, "EARLY"); // a real batch, held for the other order
  const wrongBatch = page.getByRole("alert").filter({ hasText: "Wrong batch. Pack the batch shown for this order." });
  await expect(wrongBatch).toBeVisible();
  // Really readable without scrolling: nothing lies on top of it, also on a phone.
  await expect
    .poll(() => wrongBatch.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return top !== null && el.contains(top);
    }))
    .toBe(true);
  await expect(items.getByText("0 / 1", { exact: true })).toBeVisible();
  await screenCheck(page);
  await scan(page, "LATER");
  await expect(page.getByText(`${milk} · LATER: 1 of 1`)).toBeVisible();

  await scan(page, barcode);
  await expect(page.getByText(`${box}: 1 of 2`)).toBeVisible();
  await expect(complete).toBeDisabled();
  await scan(page, barcode.toLowerCase());
  await expect(page.getByText(`${box}: 2 of 2`)).toBeVisible();
  await scan(page, barcode);
  await expect(page.getByRole("alert").filter({ hasText: "The order doesn't need more of this item." })).toBeVisible();
  await screenCheck(page);
  expect((await page.locator("body").innerText()).match(MONEY)).toBeNull();

  await complete.click();
  await expect(page.getByText(`${combo.number} is packed.`)).toBeVisible();
  await expect(page.getByRole("link", { name: "Ship / Book parcel" })).toHaveAttribute("href", `/logistics?view=dispatch&orderId=${combo.id}`);
  await screenCheck(page);
  const [row] = await db((sql) => sql<{ status: string; verified: boolean }[]>`
    select o.status::text as status, exists (select 1 from public.audit_logs a where a.entity_id = o.id::text and a.action like 'order.pack%') as verified from public.orders o where o.id = ${combo.id}`);
  expect(row).toEqual({ status: "packed", verified: true });
  await page.getByRole("button", { name: "Scan next order" }).click();
  await expect(page.getByLabel("Order number")).toBeFocused();
  await page.getByLabel("Order number").fill(`NONE-${tag}`);
  await page.getByLabel("Order number").press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: `NONE-${tag}` })).toBeVisible();
});

test("a hardware scanner only types: no scan is lost, wherever the cursor is", async ({ page }) => {
  const type = async (code: string) => {
    await page.keyboard.type(code);
    await page.keyboard.press("Enter");
  };
  // An order that is already packed is no dead end: the next order can be scanned at once.
  await signIn(page, "warehouse", `/logistics/packing?order=${combo.id}`);
  await expect(page.getByText("This order is already packed and checked.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Ship / Book parcel" })).toBeVisible();
  await expect(page.getByLabel("Order number")).toBeFocused();
  await screenCheck(page);
  await type(big.number);
  await expect(page.getByRole("heading", { level: 2, name: big.number })).toBeVisible();

  await expect(page.locator("#pack-scan")).toBeFocused();
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await type(milk);
  await expect(page.getByText(`Now scan the batch of ${milk}.`)).toBeVisible();
  await page.getByRole("heading", { level: 1 }).click();
  await type("early");
  await expect(page.getByText(`${milk} · early: 1 of 2`)).toBeVisible();

  // The Enter of a scan never confirms "Start over".
  await page.getByRole("button", { name: "Start over" }).click();
  await expect(dialog(page)).toContainText("Clear everything you scanned for this order?");
  await screenCheck(page);
  await type(milk);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Items to scan" }).getByText("1 / 2", { exact: true })).toBeVisible();

  // A scan that lands in "Units per scan" is reported, and the next one counts.
  await page.getByLabel("Units per scan").click();
  await page.keyboard.type("2");
  await type(barcode);
  await expect(page.getByRole("alert").filter({ hasText: "It is set back to 1" })).toBeVisible();
  await expect(page.getByLabel("Units per scan")).toHaveValue("1");
  await type(barcode);
  await expect(page.getByText(`${box}: 1 of 1`)).toBeVisible();

  // A different item instead of the batch: said out loud, not dropped.
  await type(milk);
  await type(barcode);
  await expect(page.getByRole("alert").filter({ hasText: `${milk} was not counted` })).toBeVisible();

  await page.getByRole("button", { name: "Another order" }).click();
  await dialog(page).getByRole("button", { name: "Clear scans" }).click();
  await expect(page.getByLabel("Order number")).toBeFocused();
  await type(`NONE-${tag}`);
  await expect(page.getByRole("alert").filter({ hasText: `NONE-${tag}` })).toBeVisible();
  // The next scan replaces the unknown number instead of being added to it.
  await expect(page.getByLabel("Order number")).toBeFocused();
  await type(big.number);
  await expect(page.getByRole("heading", { level: 2, name: big.number })).toBeVisible();
});

test("a refused Pack button leads to the scan; the pick list leads there too and can be completed", async ({ page }) => {
  await signIn(page, "warehouse", `/orders?orderId=${big.id}`);
  await dialog(page).getByLabel("Move to").selectOption("packed");
  await dialog(page).getByRole("button", { name: "Update status" }).click();
  await expect(dialog(page).getByText("This order holds units from specific batches. Scan it on the packing screen first.")).toBeVisible();
  await expect(dialog(page).getByRole("link", { name: "Scan & Pack" }).first()).toHaveAttribute("href", `/logistics/packing?order=${big.id}`);
  await screenCheck(page);

  await page.goto(listUrl);
  await page.getByRole("link", { name: `Open ${big.number} in Packing Scan` }).click();
  await page.waitForURL(/\/logistics\/packing\?order=/);
  await page.getByLabel("Units per scan").fill("2");
  await scan(page, milk);
  await scan(page, "early");
  await expect(page.getByText(`${milk} · early: 2 of 2`)).toBeVisible();
  await scan(page, milk);
  await page.getByRole("button", { name: /^LATER · expires/ }).click();
  await expect(page.getByText(`${milk} · LATER: 1 of 1`)).toBeVisible();
  await scan(page, box);
  await page.getByRole("button", { name: "Complete packing" }).click();
  await expect(page.getByText(`${big.number} is packed.`)).toBeVisible();

  await page.goto(listUrl);
  await page.getByRole("button", { name: "Mark completed" }).click();
  await expect(page.getByText("Pick list completed.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark completed" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel list" })).toHaveCount(0);
  await screenCheck(page);
});

test("sales and viewers get 403 on picking and packing, and no link to them", async ({ page, consoleGuard }) => {
  consoleGuard.allow(/403/);
  for (const [i, who] of (["sales", "viewer"] as const).entries()) {
    if (i === 0) await signIn(page, who);
    else await switchUser(page, who);
    await expect(page.locator('a[href^="/logistics/pick-lists"], a[href^="/logistics/packing"]')).toHaveCount(0);
    for (const path of ["/logistics/pick-lists", listUrl, "/logistics/packing", `/logistics/packing?order=${big.id}`]) {
      expect((await page.goto(path))!.status(), `${who} ${path}`).toBe(403);
    }
    expect((await page.request.get(`${listUrl}/pdf`)).status()).toBe(403);
  }
});
