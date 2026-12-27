import type { Page } from "@playwright/test";

import { expect, screenCheck, signIn, test } from "./fixtures";

async function px(page: Page, selector: string, prop: "height" | "fontSize" | "width" = "height") {
  return page.locator(selector).first().evaluate((el, key) => {
    const style = getComputedStyle(el);
    return key === "fontSize" ? parseFloat(style.fontSize) : (el as HTMLElement).getBoundingClientRect()[key === "width" ? "width" : "height"];
  }, prop);
}

test.describe("desktop compact density", () => {
  test.skip(({ isMobile }) => isMobile, "desktop mouse");

  test("controls, type, top bar, tables, and catalog rows compact on 1440×900", async ({ page }) => {
    await signIn(page, "admin", "/dashboard");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await px(page, "header")).toBeGreaterThanOrEqual(46);
    expect(await px(page, "header")).toBeLessThanOrEqual(50);
    expect(await px(page, "h1", "fontSize")).toBeGreaterThanOrEqual(17);
    expect(await px(page, "h1", "fontSize")).toBeLessThanOrEqual(19);
    expect(await px(page, "[data-kpi], .text-kpi", "fontSize")).toBeGreaterThanOrEqual(19);
    expect(await px(page, ".text-kpi", "fontSize")).toBeLessThanOrEqual(21);

    await page.goto("/catalog?section=items&all=1");
    const add = page.getByRole("button", { name: "Add item" });
    await expect(add).toBeVisible();
    const addBox = await add.boundingBox();
    expect(addBox!.height).toBeGreaterThanOrEqual(32);
    expect(addBox!.height).toBeLessThanOrEqual(36);
    const body = await page.locator("table").first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(body).toBeGreaterThanOrEqual(12.5);
    expect(body).toBeLessThanOrEqual(13.5);
    const small = await page.locator(".text-xs").first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(small).toBeGreaterThanOrEqual(12);
    const row = page.locator("table tbody tr").first();
    await expect(row).toBeVisible();
    const rowH = (await row.boundingBox())!.height;
    expect(rowH).toBeGreaterThanOrEqual(36);
    expect(rowH).toBeLessThanOrEqual(44);
    const visibleRows = await page.locator("table tbody tr").evaluateAll((rows) =>
      rows.filter((row) => {
        const box = row.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= window.innerHeight && box.height > 0;
      }).length
    );
    expect(visibleRows).toBeGreaterThanOrEqual(15);

    await page.goto("/orders");
    const orderRow = page.locator("table tbody tr").first();
    await expect(orderRow).toBeVisible();
    const orderH = (await orderRow.boundingBox())!.height;
    expect(orderH).toBeGreaterThanOrEqual(36);
    expect(orderH).toBeLessThanOrEqual(44);
    await screenCheck(page);
  });

  test("POS and packing keep 44px controls on a desktop mouse", async ({ page }) => {
    await signIn(page, "admin", "/pos");
    await expect(page.locator("[data-density='touch']")).toBeVisible();
    const posField = page.locator("#pos-register");
    await expect(posField).toBeVisible();
    expect((await posField.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await posField.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    const posScan = page.locator("#pos-scan");
    if (await posScan.count()) {
      expect((await posScan.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }

    await page.goto("/logistics/packing");
    await expect(page.locator("[data-density='touch']")).toBeVisible();
    const packField = page.locator("#pack-order");
    await expect(packField).toBeVisible();
    expect((await packField.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await packField.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await page.goto("/orders");
    const scanPack = page.getByRole("link", { name: /Scan & Pack/ }).first();
    await expect(scanPack).toBeVisible();
    await scanPack.click();
    await expect(page.locator("[data-density='touch']")).toBeVisible();
    const packScan = page.locator("#pack-scan");
    await expect(packScan).toBeVisible();
    expect((await packScan.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await packScan.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    const sku = (await page.locator("section[aria-labelledby='pack-items'] li p.font-mono").first().innerText()).trim();
    expect(sku.length).toBeGreaterThan(0);
    await packScan.fill(sku);
    await packScan.press("Enter");
    const startOver = page.getByRole("button", { name: "Start over" });
    await expect(startOver).toBeVisible();
    expect((await startOver.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await startOver.click();
    const dialogBack = page.getByRole("dialog").getByRole("button", { name: "Back" });
    await expect(dialogBack).toBeVisible();
    expect((await dialogBack.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await dialogBack.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(14);
    await dialogBack.click();
    await screenCheck(page);
  });

  test("200% zoom stays readable on orders and catalog", async ({ page }) => {
    await signIn(page, "admin", "/orders");
    await page.setViewportSize({ width: 720, height: 450 });
    await screenCheck(page);
    const ordersAdd = page.getByRole("button", { name: /New order|Add/ }).first();
    if (await ordersAdd.count()) await expect(ordersAdd).toBeVisible();
    await page.goto("/catalog?section=items&all=1");
    await screenCheck(page);
    await expect(page.getByRole("button", { name: "Add item" })).toBeVisible();
  });
});

test.describe("phone density", () => {
  test.skip(({ isMobile }) => !isMobile, "phone");

  test("buttons and fields stay 44px and inputs stay 16px", async ({ page }) => {
    await signIn(page, "admin", "/catalog?section=items&all=1");
    const add = page.getByRole("button", { name: "Add item" });
    await expect(add).toBeVisible();
    expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.getByRole("button", { name: "Add item" }).click();
    const field = page.getByRole("dialog").locator("input").first();
    await expect(field).toBeVisible();
    expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await field.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await screenCheck(page);
  });
});
