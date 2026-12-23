import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect as baseExpect, expectNoHorizontalOverflow, signIn, test } from "./fixtures";

/**
 * Phase 7: live alerts. Header Notification Center + SSE stream (toast, chime mute, per-user read
 * receipts), deep links, Sandbox Order Surge batching, preferences matrix, admin Quiet Hours /
 * Surge / rules / channel connectors (incl. SSRF refusal) / one-time webhook secret rotation, and
 * the role gates (warehouse money-stripped, viewer / sales rep / warehouse refused the admin tabs).
 * Runs against `next start` on desktop (1440) and mobile (390). Run with `--trace off` on the dev laptop.
 */

test.describe.configure({ timeout: Number(process.env.E2E_TIMEOUT ?? 600_000) });
test.use({
  actionTimeout: 120_000,
  navigationTimeout: 120_000,
  screenshot: "only-on-failure",
  launchOptions: { args: ["--disable-gpu", "--disable-extensions", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=384"] },
});
const expect = baseExpect.configure({ timeout: 60_000 });

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";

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

const bell = (page: Page) => page.getByRole("button", { name: /^Notifications — / });
const unreadOf = async (page: Page): Promise<number> => {
  const label = (await bell(page).getAttribute("aria-label")) ?? "";
  const m = /(\d+) unread/.exec(label);
  return m ? Number(m[1]) : 0;
};

test.describe("phase 7 alerts", () => {
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    await db(async (sql) => {
      await sql`update public.tenants set sandbox_mode = true where id = ${TENANT_ONE}`;
      // Close any surge window left open by earlier suites / seed data so the first alerts are individual.
      await sql`update public.notifications set batch_window_end = now() - interval '1 second'
                where tenant_id = ${TENANT_ONE} and is_batch and batch_window_end > now()`;
      await sql`insert into public.notification_settings (tenant_id, surge_enabled, surge_threshold, surge_window_seconds, quiet_hours_enabled)
                values (${TENANT_ONE}, false, 5, 300, false)
                on conflict (tenant_id) do update set surge_enabled = false, surge_threshold = 5, surge_window_seconds = 300, quiet_hours_enabled = false`;
    });
  });

  test.afterAll(async () => {
    await db(async (sql) => {
      await sql`update public.tenants set sandbox_mode = false where id = ${TENANT_ONE}`;
      await sql`update public.notification_settings set surge_enabled = true, quiet_hours_enabled = false, quiet_start = null, quiet_end = null where tenant_id = ${TENANT_ONE}`;
    });
  });

  test("live stream: toast, chime mute, per-user mark read (a second member stays unread)", async ({ page, browser }) => {
    const streamOpened = page.waitForResponse((r) => r.url().includes("/api/notifications/stream") && r.status() === 200, { timeout: 90_000 });
    await signIn(page, "admin", "/settings/notifications/rules");
    await streamOpened;
    await expect(bell(page)).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // Sandbox simulator emits one order; the open stream pushes it as a toast (5 s poll).
    await page.getByRole("button", { name: "Single order drop" }).click();
    const toast = page.getByRole("status").filter({ hasText: /New Amazon order SBX-/ }).first();
    await expect(toast).toBeVisible({ timeout: 60_000 });
    await toast.getByRole("button", { name: "Dismiss alert" }).click();

    // A second member of the same tenant sees it unread too.
    const opsContext = await browser.newContext({ viewport: page.viewportSize(), baseURL: new URL(page.url()).origin });
    const ops = await opsContext.newPage();
    const opsProblems: string[] = [];
    ops.on("console", (m) => {
      if (m.type() === "error" || /hydrat|did not match/i.test(m.text())) opsProblems.push(m.text());
    });
    ops.on("pageerror", (e) => opsProblems.push(e.message));
    await signIn(ops, "ops", "/dashboard");
    await expect(bell(ops)).toBeVisible();
    const opsUnread = await unreadOf(ops);
    expect(opsUnread).toBeGreaterThan(0);

    // Chime mute toggle is per tab and stored in localStorage.
    await bell(page).click();
    await page.getByRole("button", { name: "Mute chime in this tab" }).click();
    await expect(page.getByRole("button", { name: "Unmute chime in this tab" })).toBeVisible();
    expect(await page.evaluate(() => window.localStorage.getItem("oms_notification_chime_muted"))).toBe("1");
    await page.getByRole("button", { name: "Unmute chime in this tab" }).click();
    expect(await page.evaluate(() => window.localStorage.getItem("oms_notification_chime_muted"))).toBe("0");

    // Per-user Mark read: the admin's count drops by one, the ops member's does not.
    const before = await unreadOf(page);
    expect(before).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Mark read" }).first().click();
    await expect.poll(() => unreadOf(page), { timeout: 60_000 }).toBe(before - 1);
    await ops.reload();
    expect(await unreadOf(ops)).toBe(opsUnread);

    // Mark all as read clears the admin's bell only.
    await page.getByRole("button", { name: "Mark all as read" }).click();
    await expect.poll(() => unreadOf(page), { timeout: 60_000 }).toBe(0);
    await ops.reload();
    expect(await unreadOf(ops)).toBe(opsUnread);

    expect(opsProblems, opsProblems.join("\n")).toEqual([]);
    await opsContext.close();
  });

  test("a notification deep link opens the target order drawer", async ({ page }) => {
    const order = await db(async (sql) => {
      const rows = await sql<{ id: string }[]>`select id from public.orders where tenant_id = ${TENANT_ONE} and deleted_at is null and source <> 'pos' order by created_at limit 1`;
      return rows[0]!.id;
    });
    const title = `Deep link order ${Date.now().toString(36)}`;
    await db((sql) => sql`
      insert into public.notifications (tenant_id, event_type, entity_type, entity_id, title, deep_link, dedupe_key, audience_roles, payload)
      values (${TENANT_ONE}, 'order.created', 'order', ${order}, ${title}, ${`/orders?orderId=${order}`}, ${`e2e:deep:${title.replace(/ /g, "-")}`},
              array['tenant_admin', 'operations_manager']::text[], '{}'::jsonb)`);
    await signIn(page, "admin", "/dashboard");
    await bell(page).click();
    await page.getByRole("link", { name: new RegExp(title) }).first().click();
    await page.waitForURL(new RegExp(`/orders\\?.*orderId=${order}`), { timeout: 60_000 });
    await expect(page.getByRole("dialog")).toBeVisible();
    await expectNoHorizontalOverflow(page);

    const quote = await db(async (sql) => {
      const rows = await sql<{ id: string }[]>`select id from public.quotations where tenant_id = ${TENANT_ONE} and deleted_at is null order by created_at limit 1`;
      return rows[0]?.id ?? null;
    });
    if (quote) {
      const qTitle = `Deep link quote ${Date.now().toString(36)}`;
      await db((sql) => sql`
        insert into public.notifications (tenant_id, event_type, entity_type, entity_id, title, deep_link, dedupe_key, audience_roles, payload)
        values (${TENANT_ONE}, 'quote.accepted', 'quotation', ${quote}, ${qTitle}, ${`/quotations?quotationId=${quote}`}, ${`e2e:deep:${qTitle.replace(/ /g, "-")}`},
                array['tenant_admin', 'operations_manager']::text[], '{}'::jsonb)`);
      await page.goto("/dashboard");
      await bell(page).click();
      await page.getByRole("link", { name: new RegExp(qTitle) }).first().click();
      await page.waitForURL(new RegExp(`/quotations\\?.*quotationId=${quote}`), { timeout: 60_000 });
      await expect(page.getByRole("dialog")).toBeVisible();
    }
  });

  test("Sandbox Order Surge collapses into one summary; delivery logs page loads", async ({ page }) => {
    await db((sql) => sql`update public.notification_settings set surge_enabled = true where tenant_id = ${TENANT_ONE}`);
    await signIn(page, "admin", "/settings/notifications/rules");
    await page.getByRole("button", { name: "Order surge (6)" }).click();
    await expect(page.getByText(/Emitted 6 sandbox events/)).toBeVisible();
    await page.reload();
    await bell(page).click();
    await expect(page.getByText(/\d+ new orders in the last 5 minutes/).first()).toBeVisible({ timeout: 60_000 });
    await page.keyboard.press("Escape");

    await page.goto("/settings/notifications/delivery-logs");
    await expect(page.getByRole("heading", { name: "Delivery logs" }).first()).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await db((sql) => sql`update public.notification_settings set surge_enabled = false where tenant_id = ${TENANT_ONE}`);
  });

  test("preferences matrix edit persists", async ({ page }) => {
    await signIn(page, "ops", "/settings/notifications/preferences");
    const box = page.getByRole("checkbox", { name: "Notify New order via Slack" });
    await expect(box).toBeVisible();
    const was = await box.isChecked();
    await box.setChecked(!was);
    await page.getByRole("button", { name: "Save changes" }).first().click();
    await expect(page.getByText("Changes saved.").first()).toBeVisible();
    await page.reload();
    expect(await page.getByRole("checkbox", { name: "Notify New order via Slack" }).isChecked()).toBe(!was);
    await page.getByRole("checkbox", { name: "Notify New order via Slack" }).setChecked(was);
    await page.getByRole("button", { name: "Save changes" }).first().click();
    await expect(page.getByText("Changes saved.").first()).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test("admin: Quiet Hours / Surge edit, channel connector save + SSRF refusal, webhook secret shown once", async ({ page }) => {
    await signIn(page, "admin", "/settings/notifications/rules");
    await expect(page.getByRole("heading", { name: "Rules, channels & integrations" })).toBeVisible();

    // Surge threshold + Quiet Hours.
    await page.getByLabel("Batch threshold").fill("7");
    const quiet = page.getByLabel("Quiet hours", { exact: true });
    await quiet.setChecked(true);
    await page.getByLabel("Quiet start").fill("22:00");
    await page.getByLabel("Quiet end").fill("07:00");
    await page.getByRole("button", { name: "Save changes" }).first().click();
    await expect(page.getByText("Changes saved.").first()).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Batch threshold")).toHaveValue("7");
    await expect(page.getByLabel("Quiet start")).toHaveValue("22:00");
    await page.getByLabel("Quiet hours", { exact: true }).setChecked(false);
    await page.getByLabel("Batch threshold").fill("5");
    await page.getByRole("button", { name: "Save changes" }).first().click();
    await expect(page.getByText("Changes saved.").first()).toBeVisible();

    // Routing rule edit.
    await page.getByRole("button", { name: /Edit rule/ }).first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Changes saved.").first()).toBeVisible();
    await page.keyboard.press("Escape").catch(() => undefined);

    // Channel connector: a live Slack target pointing at an internal address is refused, nothing is stored.
    await page.getByRole("button", { name: "Add channel" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("combobox").first().click();
    await page.getByRole("option", { name: /Slack/ }).click();
    await drawer.getByRole("combobox").nth(2).click();
    await page.getByRole("option", { name: "Live" }).click();
    await drawer.getByLabel("Display name").fill("SSRF probe");
    await drawer.getByLabel("Webhook URL").fill("http://169.254.169.254/latest/meta-data");
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.getByText("Use a hooks.slack.com incoming webhook URL.")).toBeVisible();
    const stored = await db(async (sql) => {
      const rows = await sql<{ n: string }[]>`select count(*)::text n from public.notification_channel_configs where tenant_id = ${TENANT_ONE} and channel = 'slack' and not sandbox`;
      return Number(rows[0]!.n);
    });
    expect(stored).toBe(0);
    // Dismissing a toast must not close the drawer or lose what was typed.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("oms:toast", { detail: "probe" })));
    await page.locator("[data-toast] button").last().click(); // aria-hidden under the modal drawer
    await expect(drawer).toBeVisible();
    await expect(drawer.getByLabel("Display name")).toHaveValue("SSRF probe");
    await page.keyboard.press("Escape");

    // One-time webhook secret.
    await page.getByRole("combobox", { name: "Select connection" }).click();
    await page.getByRole("option", { name: /flipkart/i }).first().click();
    await page.getByRole("button", { name: "Generate / store secret" }).click();
    await expect(page.getByText("Copy this secret now")).toBeVisible();
    await expect(page.getByText("Webhook URL")).toBeVisible();
    await page.reload();
    await expect(page.getByText("Copy this secret now")).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
  });

  test("warehouse staff see alerts without money; admin tabs are refused", async ({ page, consoleGuard }) => {
    consoleGuard.allow(/status of 403/); // deliberate 403 documents below
    await signIn(page, "warehouse", "/dashboard");
    await bell(page).click();
    const popover = page.getByRole("dialog").or(page.locator("[data-radix-popper-content-wrapper]")).first();
    await expect(popover).toBeVisible();
    expect(await popover.innerText()).not.toMatch(/[₹$€£]\s?\d|\b(INR|USD|EUR|GBP)\b\s?\d/);
    await page.keyboard.press("Escape");
    for (const path of ["/settings/notifications/rules", "/settings/notifications/delivery-logs"]) {
      const res = await page.goto(path);
      expect(res?.status(), path).toBe(403);
    }
  });

  for (const who of ["viewer", "sales"] as const) {
    test(`${who} is refused the rules and delivery-log tabs`, async ({ page, consoleGuard }) => {
      consoleGuard.allow(/status of 403/); // deliberate 403 documents below
      await signIn(page, who, "/dashboard");
      for (const path of ["/settings/notifications/rules", "/settings/notifications/delivery-logs"]) {
        const res = await page.goto(path);
        expect(res?.status(), `${who} ${path}`).toBe(403);
      }
    });
  }

  test("help center shows the Alerts guide", async ({ page }) => {
    await signIn(page, "admin", "/help");
    await expect(page.getByText("Real-time order & operations alerts")).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
