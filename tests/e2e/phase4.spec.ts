import type { Page } from "@playwright/test";

import { expect, screenCheck, signIn, test } from "./fixtures";

/**
 * Phase 4: Integrations hub, write-only credential drawer, sandbox cross-listing wizard
 * (publish + Action Required), Master SKU map, Sync Logs retry, top-bar sync pill, RBAC.
 * Runs against `next start` on desktop (1440) and mobile (390); data is created with
 * project-unique SKUs and connections are find-or-create so reruns and both projects coexist.
 */

test.describe.configure({ timeout: 180_000 });

const RUN = Date.now().toString(36).toUpperCase();

function skuFor(projectName: string, label: string): string {
  const p = projectName.startsWith("mobile") ? "M" : "D";
  return `E2E4-${RUN}-${p}-${label}`;
}

async function createProduct(page: Page, sku: string, name: string): Promise<void> {
  await page.goto("/catalog?new=1");
  const drawer = page.getByRole("dialog");
  await drawer.getByLabel("Master SKU").fill(sku);
  await drawer.getByLabel("Product name").fill(name);
  await drawer.getByLabel("Selling price").fill("100");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(drawer.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });
}

/**
 * Create a sandbox connection from its hub card. A duplicate (rerun / both projects) just shows
 * an error alert; either way the sandbox connection exists afterwards. The seeded Tenant #1 also
 * has a live Amazon IN row, so the mode is always set explicitly.
 */
async function ensureSandboxConnection(page: Page, connector: string): Promise<void> {
  await page.goto(`/integrations?connector=${connector}`);
  const drawer = page.getByRole("dialog");
  const mode = drawer.getByLabel("Connection mode");
  await expect(drawer.getByRole("button", { name: "Connect channel" })).toBeVisible();
  if ((await mode.count()) > 0) await mode.selectOption("sandbox");
  await drawer.getByRole("button", { name: "Connect channel" }).click();
  // The drawer closes on success and shows an alert when the connection already exists. Leaving
  // earlier would abort the request.
  await expect
    .poll(async () => (await drawer.count()) === 0 || (await drawer.getByRole("alert").count()) > 0, { timeout: 30_000 })
    .toBe(true);
}

test.describe("unauthenticated", () => {
  test("integrations routes redirect to sign-in", async ({ page }) => {
    for (const path of ["/integrations", "/integrations/listings", "/integrations/sync"]) {
      await page.goto(path);
      await expect(page).toHaveURL(new RegExp(`/sign-in\\?next=${encodeURIComponent(path).replace(/%/g, "%")}`));
    }
    expect((await page.request.post("/api/sync/worker", { maxRedirects: 0 })).status()).toBeGreaterThanOrEqual(400);
  });
});

test.describe("operations manager flow (tenant admin)", () => {
  test.describe.configure({ mode: "serial" });

  test("hub: connect sandbox channels; sync pill and layout hold", async ({ page }, info) => {
    await signIn(page, "admin", "/integrations");
    await expect(page.getByRole("heading", { level: 1, name: "Integrations hub" })).toBeVisible();
    await screenCheck(page);

    await ensureSandboxConnection(page, "sandbox_simulator");
    await ensureSandboxConnection(page, "amazon_in");
    await page.goto("/integrations");
    await expect(page.getByText("Connected channels")).toBeVisible();
    await screenCheck(page);

    // Sync status pill in the top bar (desktop and mobile).
    const pill = page.getByRole("button", { name: /^Channel sync status:/ });
    await expect(pill).toBeVisible();
    await pill.click();
    await expect(page.getByText("Sync queue (last 7 days)")).toBeVisible();
    await expect(page.getByRole("link", { name: "View jobs & logs" })).toBeVisible();
    await page.keyboard.press("Escape");
    expect(info.project.name).toBeTruthy();
  });

  test("credential drawer is write-only: secrets are masked after save and never rendered back", async ({ page }) => {
    await signIn(page, "admin", "/integrations");
    const list = page.locator("section", { has: page.getByRole("heading", { name: "All connections" }) });
    const secret = `wc-secret-${RUN}-ZZ9876`;
    const rows = list.getByRole("button", { name: /WooCommerce/ });
    const drawer = page.getByRole("dialog");
    /** Opens the live connection. A sandbox one (the integration suite leaves one behind) has no keys to rotate. */
    const openLive = async () => {
      await expect(page.getByRole("heading", { name: "All connections" })).toBeVisible();
      for (let i = 0; i < (await rows.count()); i += 1) {
        await rows.nth(i).click();
        await expect(drawer.getByText("Masked credential preview")).toBeVisible();
        if ((await drawer.getByText("Rotate API keys").count()) > 0) return true;
        await page.keyboard.press("Escape");
        await expect(drawer).toHaveCount(0);
      }
      return false;
    };
    if (!(await openLive())) {
      await page.goto("/integrations?connector=woocommerce");
      await drawer.getByLabel("Connection mode").selectOption("live");
      const inputs = drawer.locator('input[id^="cred-"]');
      const count = await inputs.count();
      expect(count).toBeGreaterThan(0);
      for (let i = 0; i < count; i += 1) {
        const input = inputs.nth(i);
        const type = await input.getAttribute("type");
        await input.fill(type === "password" ? secret : "https://shop.example.com");
      }
      await drawer.getByRole("button", { name: "Connect channel" }).click();
      await expect(drawer.getByText("Masked credential preview")).toBeVisible({ timeout: 30_000 }).catch(() => undefined);
      await page.goto("/integrations");
      expect(await openLive()).toBe(true);
    }
    await expect(drawer.getByText("Rotate API keys").first()).toBeVisible();
    // Rotation inputs start empty; the stored secret is never present in the DOM.
    for (const input of await drawer.locator('input[id^="rotate-"]').all()) {
      await expect(input).toHaveValue("");
    }
    expect(await page.content()).not.toContain(secret);
    await screenCheck(page);
  });

  test("listing wizard: publish to Live and surface Action Required with marketplace issues", async ({ page }, info) => {
    const okSku = skuFor(info.project.name, "OK");
    await signIn(page, "admin", "/catalog?new=1");
    await createProduct(page, okSku, "E2E Wizard Item");

    await page.goto("/integrations/listings");
    await expect(page.getByRole("heading", { level: 1, name: "Listings & SKU mapping" })).toBeVisible();
    await page.getByRole("button", { name: "Create & publish" }).click();
    const wizard = page.getByRole("dialog");
    await expect(wizard.getByText("Cross-listing wizard")).toBeVisible();

    await wizard.getByRole("combobox").fill(okSku);
    await wizard.getByRole("option", { name: okSku }).getByRole("button").click();
    await wizard.getByRole("button", { name: "Continue" }).click();
    for (const label of [/Sandbox simulator/, /Amazon India.*Sandbox/]) {
      await wizard.locator("label", { hasText: label }).first().check();
    }
    await wizard.getByRole("button", { name: "Continue" }).click(); // overrides
    await wizard.getByRole("button", { name: "Continue" }).click(); // compliance (Amazon fields left blank)
    await wizard.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(wizard.getByText("Listing jobs have been queued.")).toBeVisible({ timeout: 30_000 });
    await wizard.getByRole("button", { name: /Close|Done|Continue/ }).last().click().catch(() => undefined);
    await page.keyboard.press("Escape");

    // Process the sandbox queue from the sync page.
    await page.goto("/integrations/sync");
    await page.getByRole("button", { name: "Run sandbox sync" }).first().click();
    await expect(page.getByText(/Processed \d+ jobs/)).toBeVisible({ timeout: 60_000 });

    // Master SKU map: both channel rows for the SKU, one Live and one Action required.
    await page.goto(`/integrations/listings?q=${okSku}`);
    const rows = page.locator("tbody tr", { hasText: okSku });
    await expect(rows).toHaveCount(2, { timeout: 30_000 });
    await expect(rows.filter({ hasText: "Live" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Action required" })).toHaveCount(1);
    await screenCheck(page);

    // The error drawer lists the actionable marketplace issues.
    await rows.filter({ hasText: "Action required" }).getByRole("button", { name: okSku }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByText("Marketplace validation")).toBeVisible();
    await expect(drawer.getByText(/Missing Product Type/)).toBeVisible();
    // Internal fields are never rendered on this surface.
    await expect(drawer.getByText(/cost/i)).toHaveCount(0);
  });

  test("sync logs: a rejected job can be retried", async ({ page }, info) => {
    const sku = `${skuFor(info.project.name, "SBX-REJECT")}`;
    await signIn(page, "admin", "/catalog?new=1");
    await createProduct(page, sku, "E2E Rejected Item");
    await page.goto("/integrations/listings");
    await page.getByRole("button", { name: "Create & publish" }).click();
    const wizard = page.getByRole("dialog");
    await wizard.getByRole("combobox").fill(sku);
    await wizard.getByRole("option", { name: sku }).getByRole("button").click();
    await wizard.getByRole("button", { name: "Continue" }).click();
    await wizard.locator("label", { hasText: /Sandbox simulator/ }).first().check();
    await wizard.getByRole("button", { name: "Continue" }).click();
    await wizard.getByRole("button", { name: "Continue" }).click();
    await wizard.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(wizard.getByText("Listing jobs have been queued.")).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press("Escape");

    await page.goto("/integrations/sync");
    await page.getByRole("button", { name: "Run sandbox sync" }).first().click();
    await expect(page.getByText(/Processed \d+ jobs/)).toBeVisible({ timeout: 60_000 });
    await page.reload();
    await expect(page.getByRole("heading", { name: "Jobs", exact: true })).toBeVisible();
    await expect(page.getByText("Failed", { exact: true }).first()).toBeVisible();
    await screenCheck(page);

    const retry = page.getByRole("button", { name: "Retry" }).filter({ hasNot: page.locator("[disabled]") }).first();
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(page.getByText("Job queued for retry.")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "Logs", exact: true })).toBeVisible();
  });
});

for (const role of ["sales", "viewer"] as const) {
  test.describe(`${role}: read-only channel status`, () => {
    test("hub hides connect / key controls; listings are read-only; sync details are denied", async ({ page }) => {
      await signIn(page, role, "/integrations");
      await expect(page.getByRole("heading", { level: 1, name: "Integrations hub" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add connection" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);
      await screenCheck(page);

      // A forged create link does not open an editor for read-only roles.
      await page.goto("/integrations?connector=flipkart");
      await expect(page.getByRole("button", { name: "Connect channel" })).toHaveCount(0);
      await expect(page.getByLabel("Connection mode")).toHaveCount(0);

      await page.goto("/integrations/listings");
      await expect(page.getByRole("button", { name: "Create & publish" })).toHaveCount(0);
      await screenCheck(page);

      await page.goto("/integrations/sync");
      await expect(page.getByText("Sync queue details are visible to Tenant Admins and Operations Managers.")).toBeVisible();
      await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Run sandbox sync" })).toHaveCount(0);
      await screenCheck(page);
    });
  });
}
