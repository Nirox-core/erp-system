import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, signIn, test, waitForNetworkQuiet } from "./fixtures";

/**
 * Phase 5A: Order Hub, B2C POS, B2B billing, Invoice Vault, sandbox fetch, exports, RBAC.
 * Runs against `next start` on desktop (1440) and mobile (390).
 */

test.describe.configure({ timeout: 240_000 });

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** Tenant #1 is not in sandbox mode; the simulate / fetch buttons need it. Local stack only. */
async function setSandboxMode(on: boolean): Promise<void> {
  // Provided by scripts/local-env.mjs, which refuses non-loopback hosts.
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    throw new Error("Run through `node scripts/local-env.mjs` against the local stack.");
  }
  const db = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await db`update public.tenants set sandbox_mode = ${on} where id = ${TENANT_ONE}`;
  } finally {
    await db.end();
  }
}

async function runSandboxSync(page: Page): Promise<void> {
  await page.goto("/integrations/sync");
  const button = page.getByRole("button", { name: "Run sandbox sync" });
  await button.click();
  await expect(button).toBeEnabled({ timeout: 60_000 });
  await waitForNetworkQuiet(page);
}

test.describe("unauthenticated", () => {
  test("orders, POS, B2B and invoices redirect to sign-in", async ({ page }) => {
    for (const path of ["/orders", "/pos", "/b2b", "/invoices"]) {
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(307);
      expect(response.headers().location).toContain(`/sign-in?next=${encodeURIComponent(path)}`);
    }
    for (const path of ["/invoices/export?kind=register", "/invoices/export/zip"]) {
      expect((await page.request.get(path, { maxRedirects: 0 })).status()).toBeGreaterThanOrEqual(300);
    }
  });
});

test.describe("operations flow (tenant admin)", () => {
  test.describe.configure({ mode: "serial" });

  let sku = "";
  let tag = "";
  let posInvoiceId = "";

  test.beforeAll(async ({}, info) => {
    tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    sku = `E2E5-${tag}`;
    await setSandboxMode(true);
  });
  test.afterAll(async () => {
    await setSandboxMode(false);
  });

  test("seed a stocked product; catalog wizard preselects it and the picker accepts Enter", async ({ page }) => {
    await signIn(page, "admin", "/catalog?new=1");
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Master SKU").fill(sku);
    await drawer.getByLabel("Product name").fill("E2E Order Widget");
    await drawer.getByLabel("Selling price").fill("100");
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });

    await page.goto(`/catalog?q=${sku}`);
    await page.getByRole("button", { name: sku, exact: true }).click();
    const product = page.getByRole("dialog").first();
    await product.getByRole("tab", { name: "Inventory" }).click();
    await product.getByRole("button", { name: /^Adjust / }).first().click();
    const sheet = page.getByRole("dialog").last();
    await sheet.getByLabel("Movement").selectOption("receipt");
    await sheet.getByLabel("Quantity change").fill("25");
    await sheet.getByRole("button", { name: "Apply" }).click();
    await expect(sheet).toBeHidden({ timeout: 30_000 }).catch(() => undefined);

    const productId = new URL(page.url()).searchParams.get("productId");
    expect(productId).toBeTruthy();
    await page.goto(`/integrations/listings?wizard=1&productId=${productId}`);
    await expect(page.getByRole("dialog").getByText(sku).first()).toBeVisible();
    await screenCheck(page);

    await page.goto("/integrations/listings?wizard=1");
    const wizard = page.getByRole("dialog");
    await wizard.getByRole("combobox").fill(sku);
    await wizard.getByRole("combobox").press("Enter");
    await expect(wizard.getByText(`${sku} — E2E Order Widget`)).toBeVisible({ timeout: 30_000 });
  });

  test("Order Hub: manual order, filters, detail drawer, status change and tax invoice", async ({ page }) => {
    await signIn(page, "admin", "/orders");
    await expect(page.getByRole("heading", { level: 1, name: "Orders" })).toBeVisible();
    await screenCheck(page);

    await page.getByRole("button", { name: "New order" }).click();
    const create = page.getByRole("dialog");
    await create.getByLabel("Add SKU").fill(sku);
    await create.getByLabel("Add SKU").press("Enter");
    await expect(create.getByText(`${sku} · E2E Order Widget`)).toBeVisible({ timeout: 30_000 });
    // A base-currency price must not survive a switch to another currency.
    await create.getByLabel("Unit price").fill("999");
    await create.getByLabel("Currency").fill("USD");
    await expect(create.getByLabel("Unit price")).toHaveValue("");
    await create.getByLabel("Currency").fill("");
    await expect(create.getByLabel("Unit price")).toHaveValue("");
    await create.getByLabel("Customer name").fill(`Buyer ${tag}`);
    await create.getByLabel("Confirm and reserve stock").check();
    await create.getByRole("button", { name: "Create order" }).click();
    await page.waitForURL(/orderId=/, { timeout: 60_000 });

    const detail = page.getByRole("dialog");
    await expect(detail.getByText("Invoices & credit notes")).toBeVisible();
    await detail.getByLabel("Move to").selectOption("packed");
    await detail.getByRole("button", { name: "Update status" }).click();
    await expect(detail.getByText("Status updated.")).toBeVisible({ timeout: 30_000 });

    await detail.getByLabel("Document type").selectOption("tax_invoice");
    await detail.getByRole("button", { name: "Issue document" }).click();
    await expect(detail.getByText(/ issued\.$/)).toBeVisible({ timeout: 30_000 });
    await expect(detail.getByRole("link", { name: "Pick list" })).toBeVisible();
    await screenCheck(page);
    const picklist = await detail.getByRole("link", { name: "Pick list" }).getAttribute("href");
    const pdf = await page.request.get(picklist!);
    expect(pdf.headers()["content-type"]).toBe("application/pdf");

    await page.goto("/orders");
    await page.getByLabel("Search order number, external id, or customer").fill(`Buyer ${tag}`);
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect(page.getByText("1–1 of 1")).toBeVisible();
    await screenCheck(page);
  });

  test("POS: scan twice, split tender, A4 and 80mm receipt", async ({ page }) => {
    await signIn(page, "admin", "/pos");
    await expect(page.getByRole("heading", { level: 1, name: "Quick POS" })).toBeVisible();
    const code = `E5-${tag}`.slice(0, 20);
    const register = page.locator("form").filter({ has: page.getByRole("button", { name: "New register" }) });
    await register.getByLabel("Code", { exact: true }).fill(code);
    await register.getByLabel("Name", { exact: true }).fill("E2E till");
    await page.getByRole("button", { name: "New register" }).click();
    await expect(page.getByText("Register created.")).toBeVisible({ timeout: 30_000 });
    await page.getByLabel("Register", { exact: true }).selectOption({ label: `${code} — E2E till` });
    await page.getByRole("button", { name: "Open session" }).click();
    await expect(page.getByText(/^Session open ·/)).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);

    const scan = page.getByLabel("SKU or barcode");
    await expect(scan).toBeFocused();
    await scan.fill(sku);
    await scan.press("Enter");
    await scan.fill(sku);
    await scan.press("Enter");
    await expect(page.getByLabel("Quantity", { exact: true })).toHaveValue("2", { timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Checkout" })).toBeEnabled({ timeout: 30_000 });
    // A scanner's Enter in a cart field must not complete the sale.
    await page.getByLabel("Quantity", { exact: true }).press("Enter");

    await page.getByLabel("Amount").first().fill("150");
    await page.getByLabel("Tendered").fill("160");
    await page.getByRole("button", { name: "Add tender" }).click();
    await page.getByLabel("Amount").nth(1).fill("50");
    await page.getByRole("button", { name: "Checkout" }).click();

    const receipt = page.getByTestId("pos-receipt");
    await expect(receipt).toBeVisible({ timeout: 60_000 });
    for (const [button, format] of [["A4 tax invoice", "a4"], ["80mm receipt", "thermal"]] as const) {
      await receipt.getByRole("button", { name: button }).click();
      const href = await receipt.getByRole("link", { name: "Open PDF to print" }).getAttribute("href");
      expect(href).toContain(`format=${format}`);
      const pdf = await page.request.get(href!);
      expect(pdf.status()).toBe(200);
      expect(pdf.headers()["content-type"]).toBe("application/pdf");
      posInvoiceId = href!.match(/invoices\/([0-9a-f-]{36})/)![1]!;
    }
    await screenCheck(page);
  });

  test("credit note pays cash back from the till that took it", async ({ page }) => {
    await signIn(page, "admin", `/invoices?invoiceId=${posInvoiceId}`);
    const drawer = page.getByRole("dialog");
    // Part of the bill was paid by UPI, so cash back is a choice, not the default.
    await expect(drawer.getByLabel("Cash refund")).toHaveValue("");
    const till = await drawer.getByLabel("Cash refund").locator("option", { hasText: `E5-${tag}` }).getAttribute("value");
    await drawer.getByLabel("Cash refund").selectOption(till!);
    await drawer.getByLabel("Credit quantity").first().fill("1");
    await drawer.getByLabel("Credit note reason").fill("returned at the counter");
    await screenCheck(page);
    await drawer.getByRole("button", { name: "Issue credit note" }).click();
    await expect(drawer.getByText(/Credit note issued\. Pay the buyer .*100\.00 in cash\./)).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByText("Refunded", { exact: true })).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);
  });

  test("B2B: account, tax invoice, partial payment", async ({ page }) => {
    await signIn(page, "admin", "/b2b");
    await page.getByRole("button", { name: "New account" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Account", { exact: true }).fill(`Wholesale ${tag}`);
    await drawer.getByLabel("Credit limit").fill("5000");
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await page.waitForURL(/accountId=/, { timeout: 60_000 });

    const account = page.getByRole("dialog");
    await account.getByLabel("Add SKU").fill(sku);
    await account.getByLabel("Add SKU").press("Enter");
    await expect(account.getByLabel("Quantity", { exact: true })).toBeVisible({ timeout: 30_000 });
    // Draft prices typed in one currency must not survive a change of the account currency.
    await account.getByLabel("Unit price").fill("999");
    await account.getByLabel("Currency", { exact: true }).fill("USD");
    await account.getByRole("button", { name: "Save changes" }).click();
    await expect(account.getByLabel("Unit price")).toHaveValue("", { timeout: 30_000 });
    await account.getByLabel("Currency", { exact: true }).fill("");
    await account.getByRole("button", { name: "Save changes" }).click();
    await waitForNetworkQuiet(page);
    await account.getByLabel("Unit price").fill("100");

    await account.getByLabel("Document", { exact: true }).selectOption("tax_invoice");
    await account.getByRole("button", { name: "Create document" }).click();
    await expect(account.getByText(/^Issued /)).toBeVisible({ timeout: 60_000 });

    await account.getByLabel("Amount").fill("40");
    await account.getByRole("button", { name: "Record receipt" }).click();
    await expect(account.getByText("Receipt recorded.")).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);
  });

  test("Invoice Vault: sandbox marketplace fetch, invoice drawer, CSV and ZIP export", async ({ page }) => {
    await signIn(page, "admin", "/integrations?connector=flipkart");
    const connect = page.getByRole("dialog");
    const mode = connect.getByLabel("Connection mode");
    if ((await mode.count()) > 0) await mode.selectOption("sandbox");
    await connect.getByRole("button", { name: "Connect channel" }).click();
    await waitForNetworkQuiet(page);

    await page.goto("/orders");
    const connection = page.getByLabel("Sandbox connection");
    const flipkart = await connection.locator("option", { hasText: /flipkart/i }).first().getAttribute("value");
    await connection.selectOption(flipkart!);
    await page.getByRole("button", { name: "Simulate sandbox orders" }).click();
    await expect(page.getByText("Job queued.")).toBeVisible({ timeout: 30_000 });
    await runSandboxSync(page);

    // Shipping a marketplace order queues its invoice fetch.
    await page.goto("/orders?channel=flipkart&status=confirmed");
    await page.locator("tbody tr").first().getByRole("button").first().click();
    const order = page.getByRole("dialog");
    await order.getByLabel("Move to").selectOption("shipped");
    await order.getByLabel("Tracking number").fill(`AWB-${tag}`);
    await order.getByRole("button", { name: "Update status" }).click();
    await expect(order.getByText("Status updated.")).toBeVisible({ timeout: 30_000 });
    await runSandboxSync(page);

    await page.goto("/invoices?source=marketplace");
    await expect(page.getByRole("heading", { level: 1, name: "Invoice vault" })).toBeVisible();
    await screenCheck(page);
    await page.locator("tbody tr").first().getByRole("checkbox").check();
    await page.getByRole("button", { name: "Fetch marketplace invoices" }).click();
    await expect(page.getByText("Invoice fetch queued.")).toBeVisible({ timeout: 30_000 });

    await page.locator("tbody tr").first().getByRole("button").first().click();
    const invoice = page.getByRole("dialog");
    const href = await invoice.getByRole("link", { name: "A4" }).getAttribute("href");
    const pdf = await page.request.get(href!);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()["content-type"]).toContain("pdf");
    await screenCheck(page);

    await page.goto("/invoices");
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const kinds = page.getByLabel("Section", { exact: true }).locator("option");
    await expect(kinds.filter({ hasText: "CDNR" })).toHaveCount(1);
    await expect(kinds.filter({ hasText: "CDNUR" })).toHaveCount(1);
    for (const [action, button, extension] of [
      ["/invoices/export", "Download CSV", ".csv"],
      ["/invoices/export/zip", "Download ZIP", ".zip"],
    ] as const) {
      const form = page.locator(`form[action="${action}"]`);
      await form.getByLabel("From").fill(day(-1));
      await form.getByLabel("To").fill(day(1));
      const download = page.waitForEvent("download");
      await form.getByRole("button", { name: button }).click();
      expect((await download).suggestedFilename().endsWith(extension)).toBe(true);
    }
    await screenCheck(page);
  });
});

test.describe("role guards", () => {
  // The 403 document itself is logged by the browser.
  test.beforeEach(({ consoleGuard }) => consoleGuard.allow(/403|Forbidden|Failed to load resource/i));

  test("viewer cannot sell or export", async ({ page }) => {
    await signIn(page, "viewer");
    await page.goto("/pos");
    await expect(page.getByRole("heading", { name: "Quick POS" })).toHaveCount(0);
    await page.goto("/orders");
    await expect(page.getByRole("button", { name: "New order" })).toHaveCount(0);
    expect((await page.request.get(`/invoices/export?kind=register&from=${day(-1)}&to=${day(0)}`)).status()).toBe(403);
    await screenCheck(page);
  });

  test("warehouse staff see orders without money and no invoice vault", async ({ page }) => {
    await signIn(page, "warehouse");
    await page.goto("/orders");
    await expect(page.getByRole("columnheader", { name: "Total" })).toHaveCount(0);
    await page.goto("/invoices");
    await expect(page.getByRole("heading", { name: "Invoice vault" })).toHaveCount(0);
  });

  test("sales rep gets the POS but not billing actions", async ({ page }) => {
    await signIn(page, "sales");
    await page.goto("/pos");
    await expect(page.getByRole("heading", { level: 1, name: "Quick POS" })).toBeVisible();
    await expect(page.getByRole("button", { name: "New register" })).toHaveCount(0);
    await page.goto("/b2b");
    await expect(page.getByRole("button", { name: "New account" })).toHaveCount(0);
    await screenCheck(page);
  });
});
