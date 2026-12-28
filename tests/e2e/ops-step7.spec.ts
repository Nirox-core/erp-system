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

const CONTRAST_ROUTES: { path: string; open?: string; textarea?: boolean }[] = [
  { path: "/catalog?section=items&all=1", open: "Add item", textarea: true },
  { path: "/orders", open: "New order", textarea: true },
  { path: "/inventory", open: "Add location" },
  { path: "/quotations", open: "New quotation", textarea: true },
  { path: "/procurement", open: "New purchase order", textarea: true },
  { path: "/settings", textarea: true },
];

async function applyTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((value) => localStorage.setItem("theme", value), theme);
  await page.reload();
  if (theme === "dark") await expect(page.locator("html")).toHaveClass(/dark/);
  else await expect(page.locator("html")).not.toHaveClass(/dark/);
}

async function assertFormContrast(page: Page, compact: boolean, need: { input?: boolean; textarea?: boolean; select?: boolean }) {
  const report = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.className = "text-foreground";
    document.body.appendChild(probe);
    const foreground = getComputedStyle(probe).color;
    probe.className = "";
    probe.style.color = "hsl(var(--input))";
    const border = getComputedStyle(probe).color;
    probe.remove();
    const skip = new Set(["checkbox", "radio", "hidden", "file", "color", "range", "button", "submit", "reset", "image"]);
    const fields = [...document.querySelectorAll("input, textarea, select")].flatMap((el) => {
      if (!(el instanceof HTMLElement)) return [];
      if (el instanceof HTMLInputElement && skip.has(el.type)) return [];
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (box.width < 2 || box.height < 2 || style.visibility === "hidden" || style.display === "none") return [];
      return [{ tag: el.tagName.toLowerCase(), color: style.color, fontSize: parseFloat(style.fontSize) }];
    });
    return { foreground, border, fields };
  });
  expect(report.foreground, "foreground and input border must differ").not.toBe(report.border);
  expect(report.fields.length).toBeGreaterThan(0);
  if (need.input) expect(report.fields.some((f) => f.tag === "input")).toBe(true);
  if (need.textarea) expect(report.fields.some((f) => f.tag === "textarea")).toBe(true);
  if (need.select) expect(report.fields.some((f) => f.tag === "select")).toBe(true);
  for (const field of report.fields) {
    expect(field.color, `${field.tag} uses foreground`).toBe(report.foreground);
    expect(field.color, `${field.tag} is not the input border`).not.toBe(report.border);
    if (compact) {
      expect(field.fontSize).toBeGreaterThanOrEqual(12.5);
      expect(field.fontSize).toBeLessThanOrEqual(13.5);
    } else {
      expect(field.fontSize).toBeGreaterThanOrEqual(16);
    }
  }
}

test.describe("form control contrast", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`inputs, selects and textareas keep foreground contrast in ${theme} mode`, async ({ page, isMobile }) => {
      await signIn(page, "admin", "/catalog?section=items&all=1");
      await applyTheme(page, theme);
      for (const route of CONTRAST_ROUTES) {
        await page.goto(route.path);
        await expect(page.locator("input, textarea, select").first()).toBeVisible();
        if (route.open) {
          const opener = page.getByRole("button", { name: route.open }).first();
          if (await opener.count()) {
            await opener.click();
            await expect(page.getByRole("dialog").first()).toBeVisible();
          }
        }
        await assertFormContrast(page, !isMobile, {
          input: true,
          textarea: Boolean(route.textarea),
          select: true,
        });
        await screenCheck(page);
        if (route.open) await page.keyboard.press("Escape");
      }
    });
  }
});
