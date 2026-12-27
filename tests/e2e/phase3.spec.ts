import { expect, screenCheck, signIn, test } from "./fixtures";

/** Phase 3: catalog, product drawer, inventory snapshot, transfers, ledger, CSV, RBAC. */

test.describe("unauthenticated", () => {
  test("catalog and inventory redirect to sign-in", async ({ page }) => {
    await page.goto("/catalog");
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fcatalog/);
    await page.goto("/inventory");
    await expect(page).toHaveURL(/\/sign-in\?next=%2Finventory/);
    expect((await page.request.get("/catalog/export", { maxRedirects: 0 })).status()).toBeGreaterThanOrEqual(300);
  });
});

test.describe("operations flow (tenant admin)", () => {
  test.describe.configure({ mode: "serial" });
  const sku = `E2E-${Date.now().toString(36).toUpperCase()}`;

  test("create a product in the drawer, then find it in the catalog", async ({ page }) => {
    await signIn(page, "admin", "/catalog");
    await expect(page.getByRole("heading", { level: 1, name: "Product catalog" })).toBeVisible();
    await screenCheck(page);

    await page.getByRole("button", { name: "Add item" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("Something you buy, pack with or charge for.")).toBeVisible();
    await drawer.getByLabel("Master SKU").fill(sku);
    await drawer.getByLabel("Product name").fill("E2E Widget");
    await drawer.getByLabel("Purchase price", { exact: true }).fill("40");
    await drawer.getByLabel("Selling price").fill("100");
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });

    await page.goto(`/catalog?q=${sku}`);
    await expect(page.getByRole("button", { name: sku, exact: true })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Cost" })).toBeVisible();
    await screenCheck(page);
  });

  test("duplicate SKU shows a field error, not a crash", async ({ page }) => {
    await signIn(page, "admin", "/catalog?new=1");
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Master SKU").fill(sku);
    await drawer.getByLabel("Product name").fill("E2E Duplicate");
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.locator("#pf-sku-error")).toBeVisible({ timeout: 30_000 });
  });

  test("drawer tabs, first stock receipt from the Inventory tab", async ({ page }) => {
    await signIn(page, "admin", `/catalog?q=${sku}`);
    await page.getByRole("button", { name: sku, exact: true }).click();
    const drawer = page.getByRole("dialog").first();
    await expect(drawer.getByRole("tab", { name: "Details" })).toBeVisible();
    await drawer.getByRole("tab", { name: "Inventory" }).click();
    await drawer.getByRole("button", { name: /^Adjust / }).first().click();

    const sheet = page.getByRole("dialog").last();
    await sheet.getByLabel("Movement").selectOption("receipt");
    await sheet.getByLabel("Quantity change").fill("10");
    await sheet.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(1, { timeout: 30_000 });

    // Oversell attempt is refused with a readable message, stock unchanged.
    await drawer.getByRole("button", { name: /^Adjust / }).first().click();
    const again = page.getByRole("dialog").last();
    await again.getByLabel("Quantity change").fill("-999");
    await again.getByLabel("Reason").fill("cycle count");
    await again.getByRole("button", { name: "Apply" }).click();
    await expect(again.getByRole("alert")).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press("Escape");

    await drawer.getByRole("tab", { name: "History" }).click();
    await expect(drawer.getByRole("tab", { name: "History", selected: true })).toBeVisible();
    await screenCheck(page);
  });

  test("inventory snapshot, transfer dispatch + receive, ledger, CSV", async ({ page }) => {
    await signIn(page, "admin", `/inventory?q=${sku}`);
    await expect(page.getByRole("heading", { level: 1, name: "Inventory by location" })).toBeVisible();
    const row = page.getByRole("row").filter({ hasText: sku });
    await expect(row).toHaveCount(1);
    await expect(row.getByText("10", { exact: true }).first()).toBeVisible();
    await screenCheck(page);

    await row.getByRole("button", { name: "Transfer" }).click();
    const sheet = page.getByRole("dialog");
    await sheet.getByLabel("To").selectOption({ index: 1 });
    await sheet.getByLabel("Qty").fill("4");
    await sheet.getByRole("button", { name: "Dispatch transfer" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 30_000 });

    await page.getByRole("button", { name: "Receive transfer" }).first().click();
    await page.getByRole("dialog").getByLabel("Damaged quantity").fill("1");
    await page.getByRole("button", { name: "Confirm receipt" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByRole("row").filter({ hasText: sku })).toHaveCount(2);

    await page.goto("/inventory/ledger");
    await expect(page.getByRole("heading", { level: 1, name: "Stock movement ledger" })).toBeVisible();
    await expect(page.getByText("Read-only").first()).toBeVisible();
    await screenCheck(page);

    const csv = await page.request.get(`/inventory/export?q=${sku}`);
    expect(csv.status()).toBe(200);
    expect(csv.headers()["content-type"]).toContain("text/csv");
    expect(csv.headers()["x-audit-action"]).toBe("export.csv");
    const body = await csv.text();
    expect(body.split("\r\n")[0]).toContain("warehouse_code");
    expect(body).toContain(sku);

    const catalogCsv = await page.request.get(`/catalog/export?q=${sku}`);
    expect(catalogCsv.status()).toBe(200);
    expect((await catalogCsv.text()).split("\r\n")[0]).toContain("cost_price");
  });

  test("filters reject bad input without crashing", async ({ page }) => {
    await signIn(page, "admin", "/catalog?page=-4&kind=nope");
    await expect(page.getByText(/filters are not valid/i)).toBeVisible();
  });
});

for (const role of ["sales", "viewer"] as const) {
  test.describe(`${role}: read-only, cost-blind`, () => {
    test("catalog hides cost, margin, create, and stock-adjust controls", async ({ page }) => {
      await signIn(page, role, "/catalog");
      await expect(page.getByRole("heading", { level: 1, name: "Product catalog" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add item" })).toHaveCount(0);
      await expect(page.getByRole("columnheader", { name: "Cost" })).toHaveCount(0);
      await expect(page.getByRole("columnheader", { name: "Margin %" })).toHaveCount(0);
      await screenCheck(page);

      const res = await page.request.get("/catalog/export");
      expect(res.status()).toBe(200);
      const header = (await res.text()).split("\r\n")[0] ?? "";
      expect(header).not.toContain("cost_price");
      expect(header).not.toContain("margin_pct");
    });

    test("inventory is view-only and the ledger is forbidden", async ({ page, consoleGuard }) => {
      consoleGuard.allow(/status of 403/);
      await signIn(page, role, "/inventory");
      await expect(page.getByRole("heading", { level: 1, name: "Inventory by location" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Adjust" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Transfer" })).toHaveCount(0);
      await screenCheck(page);
      // loading.tsx streams the shell first, so the HTTP status is already 200 when forbidden()
      // renders; the rendered 403 page is what must show (and no ledger rows).
      await page.goto("/inventory/ledger");
      await expect(page.getByRole("heading", { level: 1, name: /403/ })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Stock movement ledger" })).toHaveCount(0);
    });
  });
}
