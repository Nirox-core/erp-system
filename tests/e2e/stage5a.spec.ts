import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

/**
 * Stage 5A: a refused listing reads "Action required" (never Live) with the marketplace's reason one click away, can be fixed
 * and sent again, and editing a Flipkart listing never sends or shows stock 0.
 */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();

/** Loopback migration owner (scripts/local-env.mjs), to set up a product with stock and to look at what was sent. */
async function withOwner<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

test.describe.configure({ mode: "serial", timeout: 180_000 });
test.describe("Flipkart listing: refused, fixed, edited", () => {
  let sku: string;
  let productId: string;

  test.beforeAll(async ({}, info) => {
    sku = `E2E5A-${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    await withOwner(async (sql) => {
      // No HSN on the product, so the listing's own HSN decides.
      const [p] = await sql<{ id: string }[]>`
        insert into public.products (tenant_id, sku, name, selling_price, mrp, brand)
        values (${TENANT_ONE}, ${sku}, 'Stage 5A Tee', 399, 499, 'Acme') returning id`;
      productId = p!.id;
      // Every warehouse, whichever one the connection sells from.
      await sql`
        insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
        select ${TENANT_ONE}, w.id, ${productId}, 'available', 10, 0, 'opening', 'e2e-5a-' || ${sku}::text || '-' || w.code
        from public.warehouses w where w.tenant_id = ${TENANT_ONE}`;
    });
  });

  const runSync = async (page: Page) => {
    await page.goto("/integrations/sync");
    await page.getByRole("button", { name: "Run sandbox sync" }).first().click();
    await expect(page.getByText(/Processed \d+ jobs/)).toBeVisible({ timeout: 60_000 });
  };
  const openRow = async (page: Page) => {
    await page.goto(`/integrations/listings?q=${sku}`);
    const row = page.locator("tbody tr", { hasText: sku });
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    return row;
  };
  const drawerOf = async (page: Page) => {
    const row = await openRow(page);
    await row.getByRole("button", { name: sku }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByLabel("fsn")).toBeVisible();
    return drawer;
  };
  /** Change fields, save, send. */
  const saveAndSend = async (page: Page, fields: Record<string, string>, button: "Send again" | "Queue update") => {
    const drawer = page.getByRole("dialog");
    for (const [label, value] of Object.entries(fields)) await drawer.getByLabel(label, { exact: true }).fill(value);
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });
    await drawer.getByRole("button", { name: button }).click();
    await expect(drawer.getByText("This listing is syncing")).toBeVisible({ timeout: 30_000 });
  };
  const inCatalog = async (page: Page, listing: "listed" | "nowhere", shown: boolean) => {
    await page.goto(`/catalog?q=${sku}&listing=${listing}`);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await screenCheck(page);
    await expect(page.getByText(sku, { exact: true })).toHaveCount(shown ? 1 : 0);
  };
  /** The quantity the worker sent last. */
  const lastPushed = () =>
    withOwner(async (sql) => {
      const [r] = await sql<{ qty: number }[]>`select last_pushed_qty as qty from public.channel_listings where product_id = ${productId}`;
      return r!.qty;
    });

  test("a refused publish reads Action required everywhere and opens the exact reason", async ({ page }) => {
    await signIn(page, "admin", "/integrations?connector=flipkart");
    const connect = page.getByRole("dialog");
    await expect(connect.getByRole("button", { name: "Connect channel" })).toBeVisible();
    await connect.getByLabel("Connection mode").selectOption("sandbox");
    await connect.getByRole("button", { name: "Connect channel" }).click();
    // Closes when connected; shows an alert when the other project already did it.
    await expect.poll(async () => (await connect.count()) === 0 || (await connect.getByRole("alert").count()) > 0, { timeout: 30_000 }).toBe(true);

    await page.goto("/integrations/listings");
    await page.getByRole("button", { name: "Create & publish" }).click();
    const wizard = page.getByRole("dialog");
    await wizard.getByRole("combobox").fill(sku);
    await wizard.getByRole("option", { name: sku }).getByRole("button").click();
    await wizard.getByRole("button", { name: "Continue" }).click();
    await wizard.locator("label", { hasText: /Flipkart.*Sandbox/ }).first().check();
    await wizard.getByRole("button", { name: "Continue" }).click();
    await wizard.getByRole("button", { name: "Continue" }).click(); // Flipkart details stay blank
    await wizard.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(wizard.getByText("Listing jobs have been queued.")).toBeVisible({ timeout: 30_000 });
    await runSync(page);

    const row = await openRow(page);
    await expect(row.getByText("Action required")).toBeVisible();
    await expect(row.getByText("Live", { exact: true })).toHaveCount(0);
    await screenCheck(page);
    await row.getByRole("button", { name: /Action required/ }).click();
    const error = page.getByTestId("listing-error");
    await expect(error).toBeVisible();
    await expect(error).toContainText("Missing HSN Code");
    await expect(error).toContainText("missing_hsn");
    await expect(error).toContainText("Missing Flipkart FSN");
    await screenCheck(page);
    // From another tab of the drawer the badge comes back to the reason.
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("tab").nth(1).click();
    await expect(error).toBeHidden();
    await drawer.getByRole("button", { name: /Action required/ }).click();
    await expect(error).toBeFocused();
    // Left on History, the next opening still starts on the reason.
    await drawer.getByRole("tab").nth(1).click();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await page.locator("tbody tr", { hasText: sku }).getByRole("button", { name: /Action required/ }).click();
    await expect(error).toBeVisible();
    // Unsaved corrections cannot be skipped by accident.
    await drawer.getByLabel("fsn").fill("X");
    await expect(drawer.getByRole("button", { name: "Send again" })).toBeDisabled();

    await page.goto(`/integrations/listings?q=${sku}&status=live`);
    await expect(page.locator("tbody tr", { hasText: sku })).toHaveCount(0);
    await page.goto(`/integrations/listings?q=${sku}&status=action_required`);
    await expect(page.locator("tbody tr", { hasText: sku })).toHaveCount(1);
    await inCatalog(page, "listed", false);
    await inCatalog(page, "nowhere", true);
  });

  test("the product's Channels tab shows the reason and leads to the listing", async ({ page }) => {
    await signIn(page, "admin", `/catalog?productId=${productId}&tab=channels`);
    const drawer = page.getByRole("dialog").first();
    await drawer.getByRole("tab", { name: "Channels" }).click();
    await expect(drawer.getByText(/Missing HSN Code/)).toBeVisible();
    await expect(drawer.getByText("Live", { exact: true })).toHaveCount(0);
    await screenCheck(page);
    await drawer.getByRole("button", { name: /Action required/ }).click();
    await page.waitForURL(/\/integrations\/listings\?listingId=/);
    await expect(page.getByTestId("listing-error")).toContainText("Missing HSN Code");
  });

  test("fix and send again: Live with the real quantity; later edits never send 0", async ({ page }) => {
    await signIn(page, "admin", "/integrations/listings");
    await drawerOf(page);
    await saveAndSend(
      page,
      { hsn: "6109", fsn: "TSHFSN1234567", procurementSlaDays: "2", shippingFeeLocal: "10", shippingFeeZonal: "30", shippingFeeNational: "50" },
      "Send again"
    );
    await runSync(page);
    let row = await openRow(page);
    await expect(row.getByText("Live", { exact: true })).toBeVisible();
    await expect(row.getByText("Action required")).toHaveCount(0);
    const quantity = await lastPushed();
    expect(quantity).toBeGreaterThan(0);
    await inCatalog(page, "listed", true);

    await drawerOf(page);
    await expect(page.getByTestId("listing-error")).toHaveCount(0);
    await saveAndSend(page, { "Selling price": "349", procurementSlaDays: "4", shippingFeeLocal: "0" }, "Queue update");
    await runSync(page);
    row = await openRow(page);
    await expect(row.getByText("Live", { exact: true })).toBeVisible();
    await expect(row.locator("td").filter({ hasText: new RegExp(`^${quantity}$`) }).first()).toBeVisible();
    await expect(row.locator("td").filter({ hasText: /^0$/ })).toHaveCount(0);
    expect(await lastPushed()).toBe(quantity);
    await screenCheck(page);
  });

  test("a live listing whose edit is refused stops reading Live", async ({ page }) => {
    await signIn(page, "admin", "/integrations/listings");
    await drawerOf(page);
    const before = await lastPushed();
    await saveAndSend(page, { hsn: "61095" }, "Queue update");
    await runSync(page);
    const row = await openRow(page);
    await expect(row.getByText("Live", { exact: true })).toHaveCount(0);
    await row.getByRole("button", { name: /Action required/ }).click();
    await expect(page.getByTestId("listing-error")).toContainText("HSN Code must be 4, 6, or 8 digits");
    await expect(page.getByTestId("listing-error")).toContainText("invalid_hsn");
    await screenCheck(page);
    expect(await lastPushed()).toBe(before);
    await inCatalog(page, "listed", false);
  });

  test("someone who may only look sees the reason but cannot send", async ({ page }) => {
    await signIn(page, "sales", `/integrations/listings?q=${sku}`);
    const row = page.locator("tbody tr", { hasText: sku });
    await row.getByRole("button", { name: /Action required/ }).click();
    await expect(page.getByTestId("listing-error")).toContainText("invalid_hsn");
    await expect(page.getByRole("dialog").getByRole("button", { name: "Send again" })).toHaveCount(0);
  });
});
