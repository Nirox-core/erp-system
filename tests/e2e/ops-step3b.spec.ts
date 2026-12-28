import type { Page } from "@playwright/test";
import { PDFDocument, rgb } from "pdf-lib";
import postgres from "postgres";

import { expect, openSearchPanel, screenCheck, signIn, test } from "./fixtures";

/**
 * Ops Step 3B: label upload / recrop, packing queue, bulk print, role gates.
 * Synthetic PDFs only. Run with `--trace off`.
 */
test.describe.configure({ mode: "serial", timeout: Number(process.env.E2E_TIMEOUT ?? 600_000) });
test.use({
  actionTimeout: 60_000,
  navigationTimeout: 90_000,
  screenshot: "only-on-failure",
  launchOptions: { args: ["--disable-gpu", "--disable-extensions", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=384"] },
});

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const MONEY = /199\.00|₹\s?\d|(?:cost|unit|selling)Price\\?":\s*\\?"?\d|lineTotal\\?":\s*\\?"?\d/;

async function db<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    throw new Error("Run through `node scripts/local-env.mjs` against the local stack.");
  }
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {}, connect_timeout: 20 });
    try {
      return await run(sql);
    } catch (err) {
      last = err;
      const text = err instanceof Error ? err.message : String(err);
      if (!/CONNECT_TIMEOUT|ECONNREFUSED|connection/i.test(text) || attempt === 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    } finally {
      await sql.end({ timeout: 5 }).catch(() => undefined);
    }
  }
  throw last;
}

async function switchUser(page: Page, key: Parameters<typeof signIn>[1], next?: string) {
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, key, next);
}

async function syntheticPdf(mark: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawText(mark, { x: 24, y: 720, size: 14, color: rgb(0, 0, 0) });
  page.drawText("TAX INVOICE", { x: 40, y: 200, size: 12 });
  return Buffer.from(await doc.save());
}

async function expectNoMoney(page: Page) {
  const html = await (await page.request.get(page.url())).text();
  expect(html.match(MONEY)).toBeNull();
  expect((await page.locator("body").innerText()).match(MONEY)).toBeNull();
}

const RUN = Date.now().toString(36).toUpperCase();
let tag = "";
let sku = "";
let warehouse = { id: "", code: "" };
let labelled = { id: "", number: "" };
let missing = { id: "", number: "" };

test.beforeAll(async ({}, info) => {
  tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
  sku = `S3B-${tag}`;
  await db(async (sql) => {
    [warehouse] = await sql<{ id: string; code: string }[]>`select id, code from public.warehouses where tenant_id = ${TENANT_ONE} order by code limit 1`;
  });
});

test("create an item with stock for packing labels", async ({ page }) => {
  await signIn(page, "admin", "/catalog");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByLabel(/CSV file/).setInputFiles({
    name: "catalog.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      ["sku,name,selling_price,cost_price,warehouse_code,stock_qty", `${sku},Label item ${tag},199,41.29,${warehouse.code},20`].join("\n")
    ),
  });
  await drawer.getByRole("button", { name: "Run dry-run preview" }).click();
  await drawer.getByRole("button", { name: "Confirm import" }).click();
  await expect(drawer.getByText(/Import complete/)).toBeVisible({ timeout: 90_000 });
});

test("create an order, keep it saved when a bad label fails, then attach a synthetic PDF", async ({ page }) => {
  await signIn(page, "admin", "/orders");
  await page.getByRole("button", { name: "New order" }).click();
  const create = page.getByRole("dialog");
  await create.getByLabel("Add SKU").fill(sku);
  await create.getByLabel("Add SKU").press("Enter");
  await expect(create.getByText(`${sku} · Label item ${tag}`)).toBeVisible({ timeout: 30_000 });
  await create.getByLabel("Customer name").fill(`Pack ${tag}`);
  await create.getByLabel("Confirm and reserve stock").check();
  await create.locator("#label-file").setInputFiles({ name: "not-a-label.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await create.getByRole("button", { name: "Create order" }).click();
  await expect(create.getByText("The order is saved. The label was not attached.")).toBeVisible({ timeout: 60_000 });
  await expect(create.getByRole("button", { name: "Retry upload" })).toBeVisible();
  const saved = await db(async (sql) => {
    const rows = await sql<{ id: string; number: string; status: string }[]>`
      select id, order_number as number, status::text as status from public.orders
      where tenant_id = ${TENANT_ONE} and customer_name = ${`Pack ${tag}`} and deleted_at is null`;
    return rows[0] ?? null;
  });
  expect(saved?.status).toBe("confirmed");
  labelled = { id: saved!.id, number: saved!.number };
  await create.locator("#label-file").setInputFiles({ name: "label.pdf", mimeType: "application/pdf", buffer: await syntheticPdf(`LBL-${tag}`) });
  await create.getByRole("button", { name: "Retry upload" }).click();
  await page.waitForURL(/orderId=/, { timeout: 60_000 });
  await expect(page.getByRole("dialog").getByText("Ready", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await screenCheck(page);
});

test("adjust crop from the stored original and find the order by label status", async ({ page }) => {
  await signIn(page, "admin", `/orders?orderId=${labelled.id}`);
  const detail = page.getByRole("dialog");
  await detail.getByRole("button", { name: "Adjust crop" }).click();
  await detail.getByLabel("Crop preset").selectOption("meesho");
  await detail.getByRole("textbox", { name: "Top" }).fill("2");
  await detail.getByLabel("Remember crop for this store").check();
  await detail.getByRole("button", { name: "Save crop" }).click();
  await expect(detail.getByText("Ready", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await page.goto("/orders?labelStatus=ready");
  await expect(page.getByRole("button", { name: labelled.number, exact: true })).toBeVisible({ timeout: 30_000 });
  const panel = await openSearchPanel(page);
  const ready = panel.getByRole("group", { name: "Label" }).getByRole("checkbox", { name: "Ready", exact: true });
  await expect(ready).toBeChecked();
  await screenCheck(page);
});

test("notification centre shows label ready and opens packing", async ({ page }) => {
  await signIn(page, "admin", "/dashboard");
  await page.getByRole("button", { name: /Notifications/ }).click();
  const item = page.getByRole("link", { name: /Label ready to pack/ }).first();
  await expect(item).toBeVisible({ timeout: 45_000 });
  await item.click();
  await page.waitForURL(/\/logistics\/packing/, { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "To pack" })).toBeVisible();
  await screenCheck(page);
});

test("packing queue is cost-blind, prints labels, bulk-prints with a skip, then packs", async ({ page }) => {
  await signIn(page, "admin", "/orders");
  await page.getByRole("button", { name: "New order" }).click();
  const create = page.getByRole("dialog");
  await create.getByLabel("Add SKU").fill(sku);
  await create.getByLabel("Add SKU").press("Enter");
  await expect(create.getByText(`${sku} · Label item ${tag}`)).toBeVisible({ timeout: 30_000 });
  await create.getByLabel("Customer name").fill(`Missing ${tag}`);
  await create.getByLabel("Confirm and reserve stock").check();
  await create.getByRole("button", { name: "Create order" }).click();
  await page.waitForURL(/orderId=/, { timeout: 60_000 });
  missing = await db(async (sql) => {
    const rows = await sql<{ id: string; number: string }[]>`
      select id, order_number as number from public.orders
      where tenant_id = ${TENANT_ONE} and customer_name = ${`Missing ${tag}`} and deleted_at is null`;
    return rows[0]!;
  });

  await page.goto(`/logistics/packing?q=${encodeURIComponent(sku)}`);
  await expect(page.getByRole("heading", { name: "To pack" })).toBeVisible();
  const card = page.locator("li").filter({ hasText: labelled.number }).first();
  await expect(card.getByText(sku)).toBeVisible();
  await expect(card.getByText("Ready", { exact: true }).first()).toBeVisible();
  await expectNoMoney(page);
  await screenCheck(page);

  for (const kind of ["cropped", "original", "item-sheet"] as const) {
    const pdf = await page.request.get(`/logistics/labels/${labelled.id}?kind=${kind}`);
    expect(pdf.status(), kind).toBe(200);
    expect(pdf.headers()["content-type"]).toContain("application/pdf");
    expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");
  }

  await page.getByLabel(`Select ${labelled.number}`).check();
  await page.getByLabel(`Select ${missing.number}`).check();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Print labels only" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/packing-labels\.pdf$/);
  await expect(page.getByText(new RegExp(`Skipped orders without a label:.*${missing.number}`))).toBeVisible({ timeout: 30_000 });

  await page.locator("li").filter({ hasText: labelled.number }).first().getByRole("link", { name: "Open to pack" }).click();
  await expect(page.locator("#pack-scan")).toBeVisible({ timeout: 30_000 });
  await page.locator("#pack-scan").fill(sku);
  await page.locator("#pack-scan").press("Enter");
  await page.getByRole("button", { name: "Complete packing" }).click();
  await expect(page.getByText(/is packed/)).toBeVisible({ timeout: 30_000 });
  await screenCheck(page);
});

test("warehouse sees no money; sales and viewers cannot upload, recrop or print", async ({ page, consoleGuard }) => {
  consoleGuard.allow(/403/);
  await switchUser(page, "warehouse", "/logistics/packing");
  await expect(page.getByRole("heading", { name: "To pack" })).toBeVisible();
  await expectNoMoney(page);
  if (!test.info().project.name.startsWith("mobile")) {
    const attach = page.getByRole("button", { name: "Attach / Recrop" }).first();
    if (await attach.count()) expect((await attach.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await screenCheck(page);

  await switchUser(page, "sales", `/orders?orderId=${missing.id}`);
  await expect(page.getByText("That order is not in this workspace.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Attach PDF" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Adjust crop" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Label only" })).toHaveCount(0);
  expect((await page.request.get(`/logistics/labels/${labelled.id}?kind=cropped`)).status()).toBe(403);
  expect((await page.request.post("/logistics/labels/bulk-print", { data: { orderIds: [labelled.id], mode: "labels_only" } })).status()).toBe(403);

  await switchUser(page, "viewer", `/orders?orderId=${missing.id}`);
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Attach PDF" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Adjust crop" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Label only" })).toHaveCount(0);
  expect((await page.request.get(`/logistics/labels/${labelled.id}?kind=cropped`)).status()).toBe(403);
  expect((await page.request.post("/logistics/labels/bulk-print", { data: { orderIds: [labelled.id], mode: "labels_only" } })).status()).toBe(403);
});
