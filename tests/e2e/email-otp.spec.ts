import { credentials, expect, screenCheck, signIn, test } from "./fixtures";

test.describe("email verification on sign-in", () => {
  test.describe.configure({ timeout: 180_000 });

  test("operations_manager completes emailed code", async ({ page }) => {
    await signIn(page, "ops", "/dashboard");
    await expect(page).toHaveURL(/\/dashboard/);
    await screenCheck(page);
  });

  test("warehouse_staff and viewer", async ({ page }) => {
    await signIn(page, "warehouse", "/inventory");
    await expect(page).toHaveURL(/\/inventory/);
    await page.goto("about:blank"); // stop alert/status polls before the session cookies are gone
    await page.context().clearCookies();
    await signIn(page, "viewer", "/catalog");
    await expect(page).toHaveURL(/\/catalog/);
    await screenCheck(page);
  });

  test("wrong code shows error state @mobile", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { email, password } = credentials("sales");
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page).toHaveURL(/\/mfa-challenge/);
    await page.locator('input[name="code"]').fill("000000");
    await page.getByRole("button", { name: /Verify code/i }).click();
    await expect(page.getByText(/isn't right|wrong/i)).toBeVisible();
    await screenCheck(page);
  });
});