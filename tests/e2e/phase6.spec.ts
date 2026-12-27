import type { Locator, Page } from "@playwright/test";
import postgres from "postgres";

import { expect as baseExpect, screenCheck, signIn, test } from "./fixtures";

/**
 * Phase 6: courier hub, shipping rules, Amazon Self-Ship toggle, rate shopping, multi-box dispatch,
 * label / packing slip / manifest, tracking -> NDR -> RTO, split receive, public tracking and RBAC.
 * Runs against `next start` on desktop (1440) and mobile (390).
 */

test.describe.configure({ timeout: Number(process.env.E2E_TIMEOUT ?? 600_000) });
// Each navigation fans out into a dozen prefetch renders; on the 7.9 GB dev laptop (see carry-forward) a page can
// take a minute or more to finish streaming, so waits are patient instead of flaky.
test.use({
  actionTimeout: 180_000,
  navigationTimeout: 180_000,
  screenshot: "only-on-failure",
  // Fewer browser processes and a capped heap: the dev laptop runs with almost no free RAM.
  launchOptions: { args: ["--disable-gpu", "--disable-extensions", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=384"] },
});
const expect = baseExpect.configure({ timeout: 90_000 });

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
const COST = "91.37";
const STREET = "42 Private Orchid Street";
const PHONE = "+919800011122";
const EMAIL = "private.buyer@example.test";
const DELIVERY_PAGES = ["/logistics/couriers", "/logistics/rules", "/logistics/manifests", "/logistics/ndr", "/logistics/rto"];

/** Fixtures and assertions the UI cannot reach. Local stack only. */
async function db<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    throw new Error("Run through `node scripts/local-env.mjs` against the local stack.");
  }
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

const shipmentStatus = (id: string) =>
  db(async (sql) => (await sql<{ status: string }[]>`select status from public.shipments where id = ${id}`)[0]?.status);

const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);

/**
 * A click that lands before React hydrates does nothing, which is common on a loaded dev laptop. Clicks again
 * until what it should open is there (opening a drawer twice is harmless).
 */
async function clickUntil(target: Locator, opened: Locator): Promise<void> {
  await expect(async () => {
    // An open drawer hides the page behind it, so a slow open must not be clicked again.
    if (await opened.isVisible()) return;
    await target.click({ timeout: 15_000 });
    await expect(opened).toBeVisible({ timeout: 20_000 });
  }).toPass({ timeout: 150_000 });
}

const courierCard = (page: Page, name: string) =>
  page.locator("div.shadow-none").filter({ has: page.getByText(name, { exact: true }) }).first();

/** Find-or-create a sandbox profile through the hub (both projects share one workspace). */
async function ensureSandboxCourier(page: Page, profile: "b2c_express" | "b2b_surface"): Promise<void> {
  await page.goto("/logistics/couriers");
  const label = profile === "b2b_surface" ? /B2B surface/ : /B2C express/;
  const card = courierCard(page, "Delhivery");
  const existing = card.getByRole("button", { name: label }).filter({ hasText: "Sandbox" });
  // count() does not wait, and the hub streams in behind a skeleton.
  await expect(card.getByRole("button", { name: "Connect", exact: true })).toBeVisible({ timeout: 60_000 });
  if ((await existing.count()) > 0) return;
  const drawer = page.getByRole("dialog");
  await clickUntil(card.getByRole("button", { name: "Connect", exact: true }), drawer.getByLabel("Service profile"));
  await drawer.getByLabel("Service profile").selectOption(profile);
  await drawer.getByLabel("Mode", { exact: true }).selectOption("sandbox");
  await drawer.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(drawer).toBeHidden({ timeout: 30_000 });
  await expect(existing.first()).toBeVisible({ timeout: 30_000 });
}

test.describe("unauthenticated", () => {
  test("logistics redirects to sign-in; tracking and the courier webhook need no session", async ({ page, consoleGuard }) => {
    consoleGuard.allow(/Failed to load resource/i);
    for (const path of ["/logistics", ...DELIVERY_PAGES]) {
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(307);
      expect(response.headers().location).toContain("/sign-in?next=");
    }
    const webhook = await page.request.post("/api/webhooks/courier/00000000-0000-4000-8000-000000000000", {
      data: "{}",
      maxRedirects: 0,
    });
    expect(webhook.status()).toBe(401);

    const track = await page.request.get("/track/founder/NOSUCHAWB123", { maxRedirects: 0 });
    expect([200, 404]).toContain(track.status());
    expect(track.headers()["referrer-policy"]).toBe("no-referrer");
    expect(track.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    expect(track.headers()["cache-control"]).toContain("no-store");
    await page.goto("/track/founder/NOSUCHAWB123");
    await expect(page.getByRole("heading", { name: "Tracking unavailable" })).toBeVisible();
    await screenCheck(page);
  });
});

test.describe("delivery flow (tenant admin)", () => {
  // Steps are find-or-create, so a retry restarts the whole chain safely when the laptop stalls a page.
  test.describe.configure({ mode: "serial", retries: 1 });

  let tag = "";
  let sku = "";
  let orderId = "";
  let shipmentId = "";
  let awb = "";

  test.beforeAll(async ({}, info) => {
    tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    sku = `E2E6-${tag}`;
  });

  test("courier hub: packs, sandbox profiles, write-only keys, one-time webhook secret", async ({ page }) => {
    await signIn(page, "admin", "/logistics/couriers");
    await expect(page.getByRole("heading", { name: "India pack" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Global pack" })).toBeVisible();
    await screenCheck(page);
    await ensureSandboxCourier(page, "b2c_express");
    await ensureSandboxCourier(page, "b2b_surface");

    // Live keys are write-only: masked after save, never sent back to the page.
    const secret = `dtdc-secret-${tag}-ZZ9876`;
    await page.goto("/logistics/couriers?provider=dtdc");
    const create = page.getByRole("dialog");
    await create.getByLabel("Mode", { exact: true }).selectOption("live");
    const inputs = create.locator('input[id^="cred-"]');
    await expect(inputs.first()).toBeVisible();
    for (const input of await inputs.all()) {
      await input.fill((await input.getAttribute("type")) === "password" ? secret : "E2E-ACCOUNT");
    }
    await create.getByRole("button", { name: "Connect", exact: true }).click();
    // A second run finds the profile already there and keeps the drawer open with an alert.
    await expect
      .poll(async () => (await create.count()) === 0 || (await create.getByRole("alert").count()) > 0, { timeout: 30_000 })
      .toBe(true);
    await page.goto("/logistics/couriers");
    const edit = page.getByRole("dialog");
    await clickUntil(courierCard(page, "DTDC").getByRole("button", { name: /express|surface/i }).first(), edit.getByText("Credential preview"));
    await expect(edit.getByText("Credential preview")).toBeVisible();
    for (const input of await edit.locator('input[id^="rot-"]').all()) await expect(input).toHaveValue("");
    expect(await page.content()).not.toContain(secret);
    await screenCheck(page);

    await page.goto("/logistics/couriers");
    const b2c = courierCard(page, "Delhivery").getByRole("button", { name: /B2C express/ }).filter({ hasText: "Sandbox" }).first();
    const drawer = page.getByRole("dialog");
    await clickUntil(b2c, drawer.getByRole("button", { name: "Rotate webhook secret" }));
    await drawer.getByRole("button", { name: "Rotate webhook secret" }).click();
    const reveal = drawer.getByText(/^whsec_/);
    await expect(reveal).toBeVisible({ timeout: 30_000 });
    const value = (await reveal.textContent())!.trim();
    await expect(drawer.getByText(/^https?:\/\/[^ ]+\/api\/webhooks\/courier\//)).toBeVisible();
    await screenCheck(page);
    await page.goto("/logistics/couriers");
    await clickUntil(b2c, page.getByRole("dialog").getByRole("button", { name: "Rotate webhook secret" }));
    expect(await page.content()).not.toContain(value);
  });

  test("shipping rules: add and remove a rule", async ({ page }) => {
    const name = `E2E rule ${tag}`;
    await signIn(page, "admin", "/logistics/rules");
    await screenCheck(page);
    const drawer = page.getByRole("dialog");
    await clickUntil(page.getByRole("button", { name: "Add rule" }), drawer.getByLabel("Name", { exact: true }));
    await drawer.getByLabel("Name", { exact: true }).fill(name);
    const courier = drawer.getByLabel("Courier profile");
    const option = await courier.locator("option", { hasText: /Delhivery.*Sandbox/ }).first().getAttribute("value");
    await courier.selectOption(option!);
    // Far above any test parcel, so it never steers another flow.
    await drawer.getByLabel("Min weight (kg)").fill("900");
    await screenCheck(page);
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer).toBeHidden({ timeout: 30_000 });
    await clickUntil(page.getByRole("button", { name }), page.getByRole("dialog").getByRole("button", { name: "Remove" }));
    page.once("dialog", (d) => void d.accept());
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByRole("button", { name })).toHaveCount(0, { timeout: 30_000 });
  });

  test("Amazon order: Self-Ship toggle persists, two cartons, sandbox AWB, documents and handover", async ({ page }) => {
    await signIn(page, "admin", "/catalog?new=1");
    const product = page.getByRole("dialog");
    await product.getByLabel("Master SKU").fill(sku);
    await product.getByLabel("Product name").fill("E2E Parcel Widget");
    await product.getByLabel("Selling price").fill("250");
    await product.getByLabel("Purchase price", { exact: true }).fill(COST);
    await product.getByRole("button", { name: "Save changes" }).click();
    await expect(product.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });

    await page.goto(`/catalog?q=${sku}`);
    await clickUntil(page.getByRole("button", { name: sku, exact: true }), page.getByRole("dialog").first().getByRole("tab", { name: "Inventory" }));
    await page.getByRole("dialog").first().getByRole("tab", { name: "Inventory" }).click();
    const sheet = page.getByRole("dialog").last();
    await clickUntil(page.getByRole("dialog").first().getByRole("button", { name: /^Adjust / }).first(), sheet.getByLabel("Movement"));
    await sheet.getByLabel("Movement").selectOption("receipt");
    await sheet.getByLabel("Quantity change").fill("10");
    await sheet.getByRole("button", { name: "Apply" }).click();
    await expect(sheet.getByRole("button", { name: "Apply" })).toBeHidden({ timeout: 30_000 });

    await page.goto("/orders");
    const form = page.getByRole("dialog");
    await clickUntil(page.getByRole("button", { name: "New order" }), form.getByLabel("Add SKU"));
    await form.getByLabel("Add SKU").fill(sku);
    await form.getByLabel("Add SKU").press("Enter");
    await expect(form.getByText(`${sku} · E2E Parcel Widget`)).toBeVisible({ timeout: 30_000 });
    await form.getByLabel("Quantity", { exact: true }).fill("2");
    await form.getByLabel("Customer name").fill(`Zed Private ${tag}`);
    await form.getByLabel("Confirm and reserve stock").check();
    await form.getByRole("button", { name: "Create order" }).click();
    await page.waitForURL(/orderId=/, { timeout: 60_000 });
    orderId = param(page, "orderId")!;

    // Turn it into a marketplace Amazon order with a full buyer address.
    await db((sql) =>
      sql.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update public.orders set source = 'marketplace', channel = 'amazon', external_order_id = ${`E2E-${tag}`},
          customer_phone = ${PHONE}, customer_email = ${EMAIL},
          shipping_address = ${tx.json({ line1: STREET, city: "Pune", region: "27", postal_code: "411001", country_code: "IN" })}
          where id = ${orderId} and tenant_id = ${TENANT_ONE}`;
      })
    );

    await page.goto(`/orders?orderId=${orderId}`);
    const order = page.getByRole("dialog");
    const mode = order.getByLabel("Marketplace fulfilment");
    await expect(mode).toHaveValue("marketplace_managed");
    await mode.selectOption("self_ship");
    await order.locator("form:has(#order-ship-mode)").getByRole("button").click();
    await expect
      .poll(() => db(async (sql) => (await sql<{ m: string | null }[]>`select shipping_mode as m from public.orders where id = ${orderId}`)[0]!.m), {
        timeout: 30_000,
      })
      .toBe("self_ship");
    await page.reload();
    await expect(page.getByRole("dialog").getByLabel("Marketplace fulfilment")).toHaveValue("self_ship");
    await screenCheck(page);

    await page.getByRole("dialog").getByRole("link", { name: "Ship / track" }).click();
    const dispatch = page.getByRole("dialog");
    await expect(dispatch.getByText("Rate & dispatch")).toBeVisible({ timeout: 30_000 });
    await dispatch.getByRole("button", { name: "Add carton" }).click();
    await dispatch.getByLabel(/^Weight \(/).nth(0).fill("6");
    await dispatch.getByLabel(/^Weight \(/).nth(1).fill("7");
    await dispatch.getByRole("button", { name: "Compare rates" }).click();
    const rate = dispatch.getByRole("button", { name: /B2B LTL/ }).first();
    await expect(rate).toBeVisible({ timeout: 30_000 });
    await rate.click();
    await expect(rate).toHaveAttribute("aria-pressed", "true");
    await screenCheck(page);
    await dispatch.getByRole("button", { name: "Book shipment" }).click();
    await page.waitForURL(/shipmentId=/, { timeout: 60_000 });
    shipmentId = param(page, "shipmentId")!;

    const drawer = page.getByRole("dialog");
    await drawer.getByRole("button", { name: "Run sandbox queue" }).click();
    await expect.poll(() => shipmentStatus(shipmentId), { timeout: 60_000 }).toBe("created");
    await page.reload();
    awb = await db(async (sql) => (await sql<{ awb: string }[]>`select awb from public.shipments where id = ${shipmentId}`)[0]!.awb);
    await expect(drawer.getByRole("heading", { name: awb })).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByText(/Child AWB/)).toHaveCount(2);
    await screenCheck(page);

    // The label is its own queue job; drain the queue until the button unlocks.
    const download = drawer.getByRole("button", { name: "Download label" });
    await expect(async () => {
      await page.reload();
      if (!(await download.isEnabled({ timeout: 10_000 }))) {
        await drawer.getByRole("button", { name: "Run sandbox queue" }).click();
        await page.waitForTimeout(3_000);
      }
      await page.reload();
      await expect(download).toBeEnabled({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    // The button's redirect path must reach Storage as a navigation, not a CORS fetch.
    const signed = page.context().waitForEvent("request", { predicate: (r) => r.url().includes("/storage/v1/object/sign/"), timeout: 60_000 });
    const popup = page.waitForEvent("popup");
    await drawer.getByRole("button", { name: "Download label" }).click();
    await signed;
    await (await popup).close();
    await expect(drawer.getByText("The label could not be opened")).toHaveCount(0);
    const label = await page.request.get(`/logistics/shipments/${shipmentId}/label`);
    expect(label.status()).toBe(200);
    expect((await label.body()).subarray(0, 4).toString()).toBe("%PDF");
    const slip = await page.request.get((await drawer.getByRole("link", { name: "Packing slip" }).getAttribute("href"))!);
    expect(slip.headers()["content-type"]).toBe("application/pdf");

    await page.goto(`/logistics?q=${awb}`);
    await page.getByLabel("Select row").check();
    await page.getByRole("button", { name: "Create manifest" }).click();
    await expect(page.getByLabel("Select row")).not.toBeChecked({ timeout: 30_000 });
    await page.goto("/logistics/manifests");
    const manifest = await db(
      async (sql) =>
        (
          await sql<{ id: string; n: string }[]>`select m.id, m.manifest_number as n from public.pickup_manifests m
            join public.shipments s on s.manifest_id = m.id where s.id = ${shipmentId}`
        )[0]!
    );
    const row = page.getByRole("row", { name: new RegExp(manifest.n) });
    expect([200, 302]).toContain((await page.request.get(`/logistics/manifests/${manifest.id}/pdf`, { maxRedirects: 0 })).status());
    await row.getByRole("button", { name: "Mark handed over" }).click();
    await expect(row.getByText("Handed over", { exact: true })).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);
  });

  test("tracking to NDR, desk confirms return, barcode split receive", async ({ page }) => {
    await signIn(page, "admin", `/logistics?shipmentId=${shipmentId}`);
    const drawer = page.getByRole("dialog");
    for (const status of ["in_transit", "ndr"]) {
      await drawer.getByLabel("Status", { exact: true }).selectOption(status);
      await drawer.getByRole("button", { name: "Update status" }).click();
      await expect.poll(() => shipmentStatus(shipmentId), { timeout: 30_000 }).toBe(status);
      await expect(drawer.getByRole("button", { name: "Update status" })).toBeEnabled({ timeout: 30_000 });
    }

    await page.goto("/logistics/ndr");
    await screenCheck(page);
    const desk = page.getByRole("dialog");
    await clickUntil(page.getByRole("button", { name: awb }), desk.getByLabel("Resolve"));
    await desk.getByLabel("Resolve").selectOption("confirm_rto");
    await desk.getByRole("button", { name: "Resolve" }).click();
    await expect(desk).toBeHidden({ timeout: 30_000 });
    await page.goto(`/logistics?shipmentId=${shipmentId}`);
    await page.getByRole("dialog").getByRole("button", { name: "Run sandbox queue" }).click();
    await expect.poll(() => shipmentStatus(shipmentId), { timeout: 60_000 }).toBe("rto_in_transit");

    await page.goto("/logistics/rto");
    const scan = page.getByLabel("Scan or enter AWB");
    await scan.fill(awb);
    await scan.press("Enter");
    await page.getByLabel(`Restock (available) ${sku}`).fill("1");
    await page.getByLabel(`Damaged ${sku}`).fill("1");
    await screenCheck(page);
    await page.getByRole("button", { name: "Receive return" }).click();
    await expect(page.getByText("Return received.")).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => shipmentStatus(shipmentId), { timeout: 30_000 }).toBe("rto_received");
  });

  test("public tracking: milestones without buyer or cost data", async ({ page, browser }) => {
    const slug = await db(async (sql) => (await sql<{ slug: string }[]>`select slug from public.tenants where id = ${TENANT_ONE}`)[0]!.slug);
    await signIn(page, "admin", "/logistics");
    // A buyer has no session and no staff cookies.
    const context = await browser.newContext({ viewport: page.viewportSize(), baseURL: new URL(page.url()).origin });
    const buyer = await context.newPage();
    const problems: string[] = [];
    buyer.on("console", (m) => {
      if (m.type() === "error" || /hydrat|did not match/i.test(m.text())) problems.push(m.text());
    });
    buyer.on("pageerror", (e) => problems.push(e.message));

    const response = await buyer.goto(`/track/${slug}/${awb}`);
    expect(response!.status()).toBe(200);
    expect(response!.headers()["referrer-policy"]).toBe("no-referrer");
    await expect(buyer.getByRole("heading", { name: "Track your order" })).toBeVisible();
    await expect(buyer.getByText(awb)).toBeVisible();
    await buyer.waitForLoadState("networkidle");
    // Both the server response (HTML + RSC payload) and the hydrated DOM.
    for (const source of [await response!.text(), await buyer.content()]) {
      for (const secret of [STREET, PHONE, PHONE.slice(3), EMAIL, `Zed Private ${tag}`, "411001", COST, "quotedFreight", "costPrice", TENANT_ONE]) {
        expect(source.includes(secret), `leaked ${secret}`).toBe(false);
      }
    }
    await screenCheck(buyer);

    await buyer.goto(`/track/${slug}/SBXDLNOSUCHAWB1`);
    await expect(buyer.getByRole("heading", { name: "Tracking unavailable" })).toBeVisible();
    await screenCheck(buyer);
    expect(problems, problems.join("\n")).toEqual([]);
    await context.close();
  });

  test("warehouse staff dispatch without credentials, freight or buyer-request controls", async ({ page }) => {
    await signIn(page, "warehouse", "/logistics/couriers");
    await expect(page.getByRole("heading", { name: "India pack" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add courier" })).toHaveCount(0);
    const connection = page.getByRole("dialog");
    await clickUntil(courierCard(page, "Delhivery").getByRole("button", { name: /B2C express/ }).first(), connection.getByLabel("Display name"));
    await expect(connection.getByText("Credential preview")).toHaveCount(0);
    await expect(connection.getByRole("button", { name: "Disconnect" })).toHaveCount(0);

    await page.goto(`/logistics?shipmentId=${shipmentId}`);
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("heading", { name: awb })).toBeVisible();
    await expect(drawer.getByText(/^Quoted/)).toHaveCount(0);
    await expect(drawer.getByRole("button", { name: "Cancel shipment" })).toHaveCount(0);
    await expect(drawer.getByRole("button", { name: "Revoke tracking link" })).toHaveCount(0);
    await expect(drawer.getByLabel("Status", { exact: true }).locator('option[value="delivered"]')).toHaveCount(1);
    await expect(drawer.getByLabel("Status", { exact: true }).locator('option[value^="rto_"]')).toHaveCount(0);
    await screenCheck(page);
  });

  test("a manager revokes the public tracking link after confirming", async ({ page }) => {
    await signIn(page, "admin", `/logistics?shipmentId=${shipmentId}`);
    const drawer = page.getByRole("dialog");
    await expect(drawer.getByRole("button", { name: "Copy tracking link" })).toBeVisible();
    await drawer.getByRole("button", { name: "Revoke tracking link" }).click();
    await expect(drawer.getByText("This cannot be undone.")).toBeVisible();
    await screenCheck(page);
    await drawer.getByRole("button", { name: "Confirm revoke" }).click();
    await expect(drawer.getByText("The public tracking link was revoked.")).toBeVisible({ timeout: 30_000 });
    await expect(drawer.getByRole("button", { name: "Copy tracking link" })).toHaveCount(0);
    await screenCheck(page);
  });
});

test.describe("role guards", () => {
  // The 403 document itself is logged by the browser.
  test.beforeEach(({ consoleGuard }) => consoleGuard.allow(/403|Forbidden|Failed to load resource/i));

  for (const role of ["sales", "viewer"] as const) {
    test(`${role}: courier, rule, manifest, NDR and RTO pages are 403`, async ({ page }) => {
      await signIn(page, role);
      for (const path of DELIVERY_PAGES) {
        const response = await page.goto(path);
        expect(response!.status(), path).toBe(403);
      }
      await page.goto("/logistics");
      await expect(page.getByRole("heading", { name: "Logistics hub" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Dispatch queue" })).toHaveCount(0);
      await screenCheck(page);
    });
  }
});
