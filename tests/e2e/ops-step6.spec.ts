import type { Page } from "@playwright/test";

import { expect, screenCheck, signIn, test } from "./fixtures";

const isPhone = () => test.info().project.name.startsWith("mobile");
const sidebar = (page: Page) => page.locator("[data-sidebar]");
const helpFab = (page: Page) => page.locator("[data-help-fab]");

async function expandSidebar(page: Page) {
  await sidebar(page).hover();
  await expect(sidebar(page)).toHaveAttribute("data-expanded", "true", { timeout: 2_000 });
}

async function collapseSidebar(page: Page) {
  await page.locator("#main").hover();
  await expect(sidebar(page)).toHaveAttribute("data-expanded", "false", { timeout: 2_000 });
}

async function mainX(page: Page) {
  const box = await page.locator("#main").boundingBox();
  if (!box) throw new Error("main is not on screen");
  return box.x;
}

test.describe("hover overlay sidebar", () => {
  test.skip(({ isMobile }) => isMobile, "desktop rail");

  test("hover opens the overlay and leaving closes it without moving the page", async ({ page }) => {
    await signIn(page, "admin", "/dashboard");
    await expect(sidebar(page)).toHaveAttribute("data-expanded", "false");
    const before = await mainX(page);
    await expandSidebar(page);
    await expect(page.getByRole("navigation", { name: "Main navigation" }).getByText("Catalog", { exact: true })).toBeVisible();
    expect(await mainX(page)).toBe(before);
    await collapseSidebar(page);
    expect(await mainX(page)).toBe(before);
    await screenCheck(page);
  });

  test("keyboard Tab opens the rail and Escape closes it", async ({ page }) => {
    await signIn(page, "admin", "/dashboard");
    await page.locator("body").click({ position: { x: 400, y: 200 } });
    await collapseSidebar(page);
    await page.keyboard.press("Tab");
    for (let i = 0; i < 12 && (await sidebar(page).getAttribute("data-expanded")) !== "true"; i += 1) {
      await page.keyboard.press("Tab");
    }
    await expect(sidebar(page)).toHaveAttribute("data-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(sidebar(page)).toHaveAttribute("data-expanded", "false");
  });

  test("accordion opens one section, marks the current icon when closed, and a one-page section is a direct link", async ({ page }) => {
    await signIn(page, "admin", "/orders");
    await expandSidebar(page);
    const nav = page.getByRole("navigation", { name: "Main navigation" });
    await expect(nav.getByRole("link", { name: "Orders", exact: true })).toBeVisible();
    await nav.getByRole("button", { name: "Catalog", exact: true }).click();
    await expect(nav.getByRole("link", { name: "Items", exact: true })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Orders", exact: true })).toHaveCount(0);
    await nav.getByRole("button", { name: "Catalog", exact: true }).click();
    await expect(nav.getByRole("link", { name: "Items", exact: true })).toHaveCount(0);
    await collapseSidebar(page);
    await expect(sidebar(page).locator("[data-nav-section='sales']")).toHaveAttribute("data-active", "true");
    await screenCheck(page);
  });

  test("a one-page section is a direct link for warehouse staff", async ({ page }) => {
    await signIn(page, "warehouse", "/dashboard");
    await expandSidebar(page);
    await expect(page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Orders", exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Sales", exact: true })).toHaveCount(0);
    await screenCheck(page);
  });

  test("no visible scrollbar at 1440×900 and 1366×640 with Settings or Sales open", async ({ page }) => {
    await signIn(page, "admin", "/settings");
    for (const size of [
      { width: 1440, height: 900 },
      { width: 1366, height: 640 },
    ]) {
      await page.setViewportSize(size);
      await expandSidebar(page);
      const settings = page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Settings", exact: true });
      if ((await settings.getAttribute("aria-expanded")) !== "true") await settings.click();
      await expect(settings).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Security events", exact: true })).toBeVisible();
      const overflow = await sidebar(page).evaluate((el) => {
        const node = el as HTMLElement;
        const scroller = node.querySelector("[data-sidebar-nav]");
        // border-r is 1px; a visible scrollbar would add more than that.
        const bar = node.offsetWidth - node.clientWidth;
        return { bar, scroll: scroller ? scroller.scrollHeight - scroller.clientHeight : 0 };
      });
      expect(overflow.bar, `visible scrollbar at ${size.width}×${size.height}`).toBeLessThanOrEqual(1);
      expect(overflow.scroll, `sidebar overflow at ${size.width}×${size.height}`).toBeLessThanOrEqual(1);
      await page.goto("/orders");
      await expandSidebar(page);
      const sales = await sidebar(page).evaluate((el) => {
        const scroller = el.querySelector("[data-sidebar-nav]");
        return scroller ? scroller.scrollHeight - scroller.clientHeight : 0;
      });
      expect(sales).toBeLessThanOrEqual(1);
    }
    await screenCheck(page);
  });
});

test.describe("touch tablet and phone", () => {
  test("tablet tap opens the rail and a tap outside closes it", async ({ page }) => {
    test.skip(isPhone(), "tablet width");
    await signIn(page, "admin", "/dashboard");
    await page.setViewportSize({ width: 820, height: 1180 });
    await expect(sidebar(page)).toBeVisible();
    await sidebar(page).locator("[data-nav-section='catalog']").click();
    await expect(sidebar(page)).toHaveAttribute("data-expanded", "true");
    await expect(page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Items", exact: true })).toBeVisible();
    await page.locator("#main").click({ position: { x: 400, y: 80 } });
    await expect(sidebar(page)).toHaveAttribute("data-expanded", "false");
  });

  test("phone menu drawer opens and lists the sections", async ({ page }) => {
    test.skip(!isPhone(), "phone");
    await signIn(page, "admin", "/dashboard");
    await page.getByRole("button", { name: "Open navigation" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("navigation", { name: "Main navigation" })).toBeVisible();
    await expect(drawer.getByRole("link", { name: "Dashboard", exact: true })).toBeVisible();
    await drawer.getByRole("button", { name: "Sales", exact: true }).click();
    await drawer.getByRole("link", { name: "Orders", exact: true }).click();
    await expect(page).toHaveURL(/\/orders/);
    await screenCheck(page);
  });
});

test.describe("help button and pop-ups", () => {
  test("the ? button opens Help, stays clear of pagination, and sits under error pop-ups", async ({ page }) => {
    await signIn(page, "admin", "/orders");
    const fab = helpFab(page);
    await expect(fab).toBeVisible();
    await expect(fab).toHaveAttribute("aria-label", "Help");
    const fabBox = await fab.boundingBox();
    if (!fabBox) throw new Error("help button missing");
    const pager = page.getByRole("navigation", { name: "Pages of the list" });
    if (await pager.count()) {
      const pagerBox = await pager.boundingBox();
      if (pagerBox) {
        const overlap =
          fabBox.x < pagerBox.x + pagerBox.width &&
          fabBox.x + fabBox.width > pagerBox.x &&
          fabBox.y < pagerBox.y + pagerBox.height &&
          fabBox.y + fabBox.height > pagerBox.y;
        expect(overlap).toBe(false);
      }
    }
    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent("oms:toast", { detail: { messages: ["Step 6 pop-up"], tone: "error" } }));
    });
    const toast = page.locator("[data-toast-item='error']").filter({ hasText: "Step 6 pop-up" });
    await expect(toast).toBeVisible();
    const toastBox = await toast.boundingBox();
    if (!toastBox) throw new Error("toast missing");
    expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(fabBox.y + 1);
    await fab.click();
    await expect(page).toHaveURL(/\/help$/);
    await screenCheck(page);
  });

  test("an open drawer covers the Help button so Save stays reachable", async ({ page }) => {
    await signIn(page, "admin", "/catalog?new=1");
    const drawer = page.getByRole("dialog");
    const save = drawer.getByRole("button", { name: "Save changes" });
    await expect(save).toBeVisible();
    const fab = helpFab(page);
    const fabBox = await fab.boundingBox();
    if (!fabBox) throw new Error("help button missing");
    const top = await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el?.closest("[data-help-fab]") ? "help" : "covered";
      },
      { x: fabBox.x + fabBox.width / 2, y: fabBox.y + fabBox.height / 2 }
    );
    expect(top).toBe("covered");
    await expect(save).toBeVisible();
    await screenCheck(page);
  });

  test("Help never covers a sticky Save bar", async ({ page }) => {
    await signIn(page, "admin", "/dashboard");
    await page.evaluate(() => {
      const bar = document.createElement("div");
      bar.setAttribute("data-form-actions", "");
      bar.className = "sticky bottom-0 z-[45]";
      bar.style.cssText = "position:fixed;right:0;bottom:0;left:0;height:72px;background:white";
      const save = document.createElement("button");
      save.type = "button";
      save.textContent = "Save changes";
      save.style.cssText = "position:absolute;right:16px;bottom:16px;height:44px;padding:0 16px";
      bar.appendChild(save);
      document.body.appendChild(bar);
    });
    const save = page.getByRole("button", { name: "Save changes" });
    await expect(save).toBeVisible();
    const box = await save.boundingBox();
    if (!box) throw new Error("save missing");
    const top = await page.evaluate(
      ({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        return el?.closest("[data-help-fab]") ? "help" : "save";
      },
      { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    );
    expect(top).toBe("save");
    await save.click();
  });
});
