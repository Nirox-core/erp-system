import type { Locator, Page } from "@playwright/test";
import postgres from "postgres";

import { expect, expectSaved, screenCheck, signIn, test } from "./fixtures";

/**
 * Step 0: every wrong field is named in a pop-up and stays red under the field; pop-ups never cover Save / Cancel; the unit of
 * measure is a list that keeps the stored strings.
 */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();

async function withOwner<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}
const savedUnit = (sku: string) => withOwner(async (sql) => (await sql<{ uom: string }[]>`select uom from public.products where tenant_id = ${TENANT_ONE} and sku = ${sku}`)[0]?.uom);

/** A barcode no other product has. */
const ean13 = () => {
  const digits = `29${String(Date.now()).slice(-10)}`;
  const sum = [...digits].reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0);
  return `${digits}${(10 - (sum % 10)) % 10}`;
};

const popups = (page: Page) => page.locator("[data-toast-item='error']");
const box = async (el: Locator) => {
  const b = await el.boundingBox();
  if (!b) throw new Error("not on screen");
  return b;
};
/** No pop-up touches this control. */
async function expectUncovered(page: Page, control: Locator) {
  await expect
    .poll(async () => {
      const c = await box(control);
      const items = await page.locator("[data-toast-item]").all();
      const boxes = await Promise.all(items.map((i) => i.boundingBox()));
      return boxes.every((b) => !b || b.y + b.height <= c.y || b.y >= c.y + c.height || b.x + b.width <= c.x || b.x >= c.x + c.width);
    })
    .toBe(true);
}

test.describe.configure({ mode: "serial", timeout: 150_000 });

test("create product: errors pop up, stay under the fields, and saving again replaces them", async ({ page }, info) => {
  const sku = `STEP0-${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
  await signIn(page, "admin", "/catalog?new=1");
  const drawer = page.getByRole("dialog");
  const save = drawer.getByRole("button", { name: "Save changes" });
  const cancel = drawer.getByRole("button", { name: "Cancel" });
  const name = drawer.getByLabel("Product name");
  await expect(name).toBeVisible();

  await test.step("two empty fields", async () => {
    await save.click();
    await expect(popups(page)).toHaveText(["Master SKU is required", "Product name is required"]);
    await expectUncovered(page, save);
    if (await cancel.count()) await expectUncovered(page, cancel);
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(drawer.locator("[data-field-error='name']")).toHaveText("Required.");
    await expect(drawer.getByLabel("Master SKU")).toBeFocused();
    await screenCheck(page);
    await page.screenshot({ path: info.outputPath("two-errors.png") });
  });

  await test.step("saving again shows them once", async () => {
    await save.click();
    await expect(popups(page)).toHaveCount(2);
  });

  await test.step("more than five collapse into the fifth", async () => {
    await drawer.getByLabel("Barcode / GTIN").fill("4006381333932");
    await drawer.getByLabel("Symbology").selectOption("ean13");
    await drawer.getByLabel("Selling price").fill("abc");
    await drawer.getByLabel("MRP / list price").fill("x");
    await drawer.getByLabel(/^Weight/).fill("heavy");
    await drawer.getByLabel(/^Length/).fill("long");
    await save.click();
    await expect(popups(page)).toHaveCount(5);
    await expect(popups(page).last()).toHaveText(/^…and \d+ more fields?$/);
    await expect(page.getByText("Selling price must be a number")).toHaveCount(await popups(page).filter({ hasText: "Selling price" }).count());
    await expect(drawer.locator("[data-field-error='sellingPrice']")).toBeVisible();
    await expect(drawer.locator("[data-field-error='weight']")).toBeVisible();
    await expectUncovered(page, save);
    const stack = await Promise.all((await popups(page).all()).map((p) => box(p)));
    for (let i = 1; i < stack.length; i += 1) expect(stack[i]!.y).toBeGreaterThanOrEqual(stack[i - 1]!.y + stack[i - 1]!.height);
    await page.screenshot({ path: info.outputPath("five-errors.png") });
  });

  await test.step("gone after five seconds, not while the mouse or focus is on them; the fields stay red", async () => {
    const close = popups(page).first().getByRole("button", { name: "Close" });
    await popups(page).first().hover();
    await page.waitForTimeout(6_000);
    await expect(popups(page)).toHaveCount(5);
    await page.keyboard.press("F9");
    await expect(close).toBeFocused();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(6_000);
    await expect(popups(page)).toHaveCount(5);
    await name.focus();
    await expect(popups(page)).toHaveCount(0, { timeout: 7_000 });
    await expect(name).toHaveAttribute("aria-invalid", "true");
    await expect(drawer.locator("[data-field-error='name']")).toBeVisible();
    await expect(save).toBeEnabled();
  });

  await test.step("correcting the fields clears them and saves", async () => {
    await name.fill("Step 0 widget");
    await expect(drawer.locator("[data-field-error='name']")).toHaveCount(0);
    await drawer.getByLabel("Master SKU").fill(sku);
    await drawer.getByLabel("Barcode / GTIN").fill(ean13());
    await save.click();
    await expect(popups(page).first()).toBeVisible();
    await drawer.getByLabel("Selling price").fill("100");
    await drawer.getByLabel("MRP / list price").fill("120");
    await drawer.getByLabel(/^Weight/).fill("1");
    await drawer.getByLabel(/^Length/).fill("10");
    await expect(drawer.getByLabel("Unit of measure")).toHaveValue("ea");
    await save.click();
    await expectSaved(page);
    await expect.poll(() => savedUnit(sku)).toBe("ea");
  });

  await test.step("choose another unit, then keep a custom one", async () => {
    await page.goto(`/catalog?q=${sku}`);
    await page.getByRole("button", { name: sku, exact: true }).click();
    const unit = drawer.getByLabel("Unit of measure");
    await expect(unit.locator("option")).toHaveCount(11);
    await unit.selectOption({ label: "Kg" });
    await save.click();
    await expectSaved(page);
    expect(await savedUnit(sku)).toBe("kg");

    await withOwner((sql) => sql`update public.products set uom = 'carton' where tenant_id = ${TENANT_ONE} and sku = ${sku}`);
    await page.goto(`/catalog?q=${sku}`);
    await page.getByRole("button", { name: sku, exact: true }).click();
    await expect(unit).toHaveValue("carton");
    await drawer.getByLabel("Brand").fill("Acme");
    await save.click();
    await expectSaved(page);
    expect(await savedUnit(sku)).toBe("carton");
    await screenCheck(page);
  });
});

test("other forms name their wrong fields the same way", async ({ page }) => {
  await signIn(page, "admin", "/procurement/suppliers?new=1");
  const drawer = page.getByRole("dialog");
  if (!(await drawer.count())) await page.getByRole("button", { name: "Add supplier" }).first().click();
  await drawer.getByLabel("Payment terms").fill("");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(popups(page).first()).toHaveText(/ is required$/);
  await expect(drawer.locator("[data-field-error='name']")).toBeVisible();
  await expect(drawer.locator("[data-field-error='paymentTermsDays']")).toBeVisible();
  await expectUncovered(page, drawer.getByRole("button", { name: "Save changes" }));
  await screenCheck(page);

  await page.goto("/settings");
  const form = page.locator("form").filter({ has: page.locator("#bp-name") });
  const before = await form.locator("#bp-name").inputValue();
  await form.locator("#bp-name").fill("");
  await form.locator("#bp-support-email").fill("nobody");
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(popups(page)).toHaveCount(2);
  await expect(form.locator("#bp-name")).toBeFocused();
  await form.locator("#bp-name").fill(before);
  await expect(form.locator("[data-field-error='name']")).toHaveCount(0);
  await expect(form.locator("[data-field-error='supportEmail']")).toBeVisible();
  await screenCheck(page);
});

test("a wrong order line is marked in its own column, before anything is sent", async ({ page }) => {
  const [product] = await withOwner((sql) => sql<{ sku: string }[]>`select sku from public.products where tenant_id = ${TENANT_ONE} and deleted_at is null and not is_bundle and sku like 'STEP0-%' order by created_at desc limit 1`);
  await signIn(page, "admin", "/orders");
  await page.getByRole("button", { name: "New order" }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByLabel("Add SKU").fill(product!.sku);
  await drawer.getByLabel("Add SKU").press("Enter");
  const quantity = drawer.locator("[data-field='lines.0.quantity']");
  const price = drawer.locator("[data-field='lines.0.unitPrice']");
  await expect(quantity).toBeVisible();
  await quantity.fill("");
  await drawer.locator("form button[type=submit]").click();
  await expect(popups(page).first()).toBeVisible();
  const message = drawer.locator("[data-field-error='lines.0.quantity']");
  await expect(message).toBeVisible();
  await expect(quantity).toBeFocused();
  const [q, p, m] = [await box(quantity), await box(price), await box(message)];
  expect(p.y).toBeCloseTo(q.y, 0);
  expect(m.y).toBeGreaterThanOrEqual(q.y + q.height);
  expect(m.x + m.width).toBeLessThanOrEqual(p.x);
  await expectUncovered(page, drawer.locator("form button[type=submit]"));
  await screenCheck(page);
});
