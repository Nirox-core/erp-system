import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import type { Page } from "@playwright/test";
import postgres from "postgres";

import { seededInt } from "../../lib/reconciliation/seeded";

import { expect as baseExpect, screenCheck, signIn, test, type UserKey } from "./fixtures";

/**
 * Phase 9: Copilot (chart, table, SQL, CSV, history, credits), digests and their alert link, forecast -> draft PO,
 * listing copy, supplier bill, usage / billing / admin credits / help, and what each role is refused.
 * Everything runs on the sandbox simulator against `next start`, on desktop (1440) and mobile (390).
 * Run with `--trace off` on the dev laptop.
 */
// Not serial: the tests do not build on each other, so one failure must not hide the rest.
test.describe.configure({ timeout: Number(process.env.E2E_TIMEOUT ?? 300_000) });
test.use({
  actionTimeout: 45_000,
  navigationTimeout: 60_000,
  screenshot: "only-on-failure",
  permissions: ["clipboard-read", "clipboard-write"],
  launchOptions: { args: ["--disable-gpu", "--disable-extensions", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=384"] },
});
const expect = baseExpect.configure({ timeout: 30_000 });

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

const dialog = (page: Page) => page.getByRole("dialog").last();
const creditsUsed = () =>
  db(async (sql) => Number((await sql<{ n: string }[]>`select coalesce(sum(credits_used), 0) as n from public.ai_usage_logs where tenant_id = ${TENANT_ONE} and created_at >= date_trunc('month', now(), 'UTC')`)[0]!.n));
const leftIn = (text: string | null) => Number(/([\d,]+) credits? left/.exec(text ?? "")?.[1]?.replace(/,/g, ""));

/** Opens the drawer from the top bar and waits until the server's status is on screen. */
async function openCopilot(page: Page) {
  await page.getByRole("button", { name: "AI Copilot", exact: true }).click();
  const drawer = dialog(page);
  await expect(drawer.getByText("Pick a question or type your own.")).toBeVisible();
  return drawer;
}

async function askIn(drawer: ReturnType<typeof dialog>, question: string) {
  await drawer.getByLabel("Your question").fill(question);
  await drawer.getByRole("button", { name: "Send question" }).click();
}

let tag = "";
let sku = "";
let supplier = "";
let supplierId = "";
let productId = "";

test.beforeAll(async ({}, info) => {
  tag = `${Date.now().toString(36).toUpperCase()}${info.project.name.startsWith("mobile") ? "M" : "D"}`;
  sku = `0-P9E-${tag}`; // sorts first: the simulated bill samples the first 20 SKUs
  supplier = `AI Supplier ${tag}`;
  const used = await creditsUsed();
  await db((sql) => sql.begin(async (tx) => {
    await tx`update public.tenants set sandbox_mode = true where id = ${TENANT_ONE}`;
    // The internal plan is unlimited: a limit makes the counter move.
    await tx`
      insert into public.platform_overrides (tenant_id, metric_key, limit_value, reason, set_by)
      select ${TENANT_ONE}, 'ai_credits', ${used + 200}, 'phase 9 e2e', id from public.users where email = 'admin@founder.test'
      on conflict (tenant_id, metric_key) do update set limit_value = excluded.limit_value`;
    productId = (await tx<{ id: string }[]>`
      insert into public.products (tenant_id, sku, name, brand, category, hsn_sac, cost_price, mrp, selling_price)
      values (${TENANT_ONE}, ${sku}, ${`Phase 9 bottle ${tag}`}, 'Acme', 'Kitchen', '732393', 100, 300, 250) returning id`)[0]!.id;
    const second = (await tx<{ id: string }[]>`
      insert into public.products (tenant_id, sku, name, cost_price, selling_price) values (${TENANT_ONE}, ${`${sku}-B`}, ${`Phase 9 lid ${tag}`}, 10, 8) returning id`)[0]!.id;
    supplierId = (await tx<{ id: string }[]>`
      insert into public.suppliers (tenant_id, name, currency, lead_time_days) values (${TENANT_ONE}, ${supplier}, 'INR', 5) returning id`)[0]!.id;
    await tx`insert into public.supplier_products (tenant_id, supplier_id, product_id, supplier_sku, default_price, is_preferred) values (${TENANT_ONE}, ${supplierId}, ${productId}, ${sku}, 90, true)`;
    const warehouse = (await tx<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at limit 1`)[0]!.id;
    await tx`
      insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
      values (${TENANT_ONE}, ${warehouse}, ${productId}, 'available', 40, 0, 'opening', ${`${tag}-o`}), (${TENANT_ONE}, ${warehouse}, ${productId}, 'available', -30, 0, 'sale', ${`${tag}-s`})`;
    const order = (await tx<{ id: string }[]>`
      insert into public.orders (tenant_id, channel, currency, external_order_id, subtotal, grand_total, status, placed_at)
      values (${TENANT_ONE}, 'shopify', 'INR', ${`P9E-${tag}`}, 1508, 1508, 'delivered', now()) returning id`)[0]!.id;
    await tx`
      insert into public.order_items (tenant_id, order_id, line_no, product_id, sku, name, quantity, unit_price, taxable_value, line_total)
      values (${TENANT_ONE}, ${order}, 1, ${productId}, ${sku}, 'Bottle', 30, 50, 1500, 1500), (${TENANT_ONE}, ${order}, 2, ${second}, ${`${sku}-B`}, 'Lid', 1, 8, 8, 8)`;
  }));
});

test.afterAll(async () => {
  await db(async (sql) => {
    await sql`update public.tenants set sandbox_mode = false where id = ${TENANT_ONE}`;
    await sql`delete from public.platform_overrides where tenant_id = ${TENANT_ONE} and metric_key = 'ai_credits' and reason = 'phase 9 e2e'`;
    // A product with stock cannot be deleted: book it out first.
    await sql`
      insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
      select tenant_id, warehouse_id, product_id, bucket, -sum(quantity_delta), 0, 'adjustment', ${`${tag}-z-`} || warehouse_id || bucket
      from public.stock_ledger where tenant_id = ${TENANT_ONE} and product_id = ${productId}
      group by tenant_id, warehouse_id, product_id, bucket having sum(quantity_delta) <> 0`;
    await sql`update public.products set deleted_at = now() where tenant_id = ${TENANT_ONE} and sku like ${`${sku}%`}`;
  });
});

test("Copilot: chart, table, verified SQL, CSV, credit counter, switching and deleting conversations", async ({ page }) => {
  await signIn(page, "admin", "/dashboard");
  let drawer = await openCopilot(page);
  const counter = drawer.getByText(/credits? left/);
  const before = leftIn(await counter.textContent());
  expect(before).toBeGreaterThan(0);

  await drawer.getByRole("button", { name: "Which SKUs are losing money after cost and freight?" }).click();
  const answer = drawer.getByRole("article").first();
  await expect(answer.getByText("Simulated")).toBeVisible();
  await expect(answer.locator("svg.recharts-surface").first()).toBeVisible();
  const cell = answer.getByRole("cell", { name: "-1,500", exact: true }).first();
  await expect(cell).toBeAttached();
  await expect(cell).toHaveCSS("font-variant-numeric", /tabular-nums/);
  await expect(answer.locator("pre")).toBeHidden();
  await answer.getByText("Verified SQL").click();
  await expect(answer.locator("pre")).toContainText(/from (public\.)?v_sku_profitability/i);
  await expect.poll(async () => leftIn(await counter.textContent())).toBe(before - 1);
  await screenCheck(page);

  const link = answer.getByRole("link", { name: "Export CSV" });
  const href = (await link.getAttribute("href"))!;
  expect(href).toMatch(/^\/api\/ai\/messages\/[0-9a-f-]{36}\/export$/);
  const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
  expect(download.suggestedFilename()).toMatch(/^copilot-.*\.csv$/);
  const csv = await readFile((await download.path())!, "utf8");
  expect(csv).toContain(sku);
  expect(csv).toContain("-1500");

  // Second conversation, this time through the command palette.
  await drawer.getByRole("button", { name: "New chat" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.getByRole("option", { name: "Ask AI Copilot..." }).click();
  drawer = dialog(page);
  const second = `RTO rate by channel ${tag}`;
  await askIn(drawer, second);
  await expect(drawer.getByRole("article")).toHaveCount(1);
  await expect(drawer.getByRole("heading", { name: "Return-to-origin rate by channel" })).toBeVisible();
  // A refused query costs nothing and says so.
  const spent = leftIn(await drawer.getByText(/credits? left/).textContent());
  await askIn(drawer, "[sandbox:bad-sql] profit");
  await expect(drawer.getByRole("alert")).toBeVisible();
  expect(leftIn(await drawer.getByText(/credits? left/).textContent())).toBe(spent);

  await drawer.getByRole("button", { name: "History" }).click();
  const history = drawer.locator("#copilot-history");
  await history.getByRole("button", { name: /^Which SKUs are losing money/ }).first().click();
  await expect(drawer.getByRole("heading", { name: "Return-to-origin rate by channel" })).toHaveCount(0);
  await expect(drawer.getByRole("article")).toHaveCount(1);
  await expect(drawer.getByRole("link", { name: "Export CSV" })).toHaveAttribute("href", href);
  await drawer.getByRole("button", { name: "History" }).click();
  await screenCheck(page);
  await history.getByRole("button", { name: `Delete conversation: ${second}` }).click();
  await history.getByRole("button", { name: `Confirm deleting conversation: ${second}` }).click();
  await expect(history.getByRole("button", { name: `Delete conversation: ${second}` })).toHaveCount(0);

  // The file belongs to its owner: 404 for a colleague, and a plain 401 (no redirect to an HTML page) when signed out.
  await page.goto("about:blank");
  await page.context().clearCookies();
  const anonymous = await page.request.get(href, { maxRedirects: 0 });
  expect(anonymous.status()).toBe(401);
  expect(anonymous.headers().location).toBeUndefined();
  await signIn(page, "ops", "/help");
  expect((await page.request.get(href, { maxRedirects: 0 })).status()).toBe(404);
});

test("digests: dashboard widget, refresh, history and the alert that opens them", async ({ page }) => {
  // The scheduled path: findings plus one alert, no credits.
  const title = await db(async (sql) => {
    await sql`delete from public.ai_insights_digests where tenant_id = ${TENANT_ONE} and kind = 'daily'`;
    // One alert a day: without this, an earlier run's alert stays where it is and no new one is sent.
    await sql`delete from public.notifications where tenant_id = ${TENANT_ONE} and event_type = 'ai.digest_ready'`;
    await sql`select app.ai_digest_build(${TENANT_ONE}, 'daily', false, true)`;
    await sql`
      insert into public.ai_insights_digests (tenant_id, kind, digest_date, summary, findings_count)
      select tenant_id, kind, digest_date - 1, summary, findings_count from public.ai_insights_digests where tenant_id = ${TENANT_ONE} and kind = 'daily'`;
    const [n] = await sql<{ title: string; deep_link: string }[]>`
      select title, deep_link from public.notifications where tenant_id = ${TENANT_ONE} and event_type = 'ai.digest_ready' order by created_at desc limit 1`;
    expect(n!.deep_link).toBe("/ai/digests");
    return n!.title;
  });
  await signIn(page, "admin", "/dashboard");
  const widget = page.locator("#ai-digest");
  await expect(widget.getByRole("heading", { name: "AI anomaly digest" })).toBeVisible();
  await expect(widget.getByText("Computed")).toBeVisible();
  await expect(widget.getByText(/lost money after cost and freight/).first()).toBeVisible();
  await screenCheck(page);

  await page.getByRole("button", { name: /^Notifications — / }).click();
  await page.getByText(title).first().click();
  await page.waitForURL(/\/ai\/digests$/);
  await expect(page.getByRole("heading", { level: 1, name: "Anomaly digest" })).toBeVisible();

  const used = await creditsUsed();
  await page.getByRole("button", { name: "Refresh Digest" }).click();
  await expect(page.locator("#ai-digest").getByText("Simulated")).toBeVisible();
  expect(await creditsUsed()).toBe(used + 1);
  await page.reload();
  await expect(page.locator("#ai-digest").getByText("Simulated")).toBeVisible();
  expect(await creditsUsed()).toBe(used + 1); // cached: free

  const history = page.getByRole("navigation", { name: "Earlier digests" });
  await history.getByRole("button").nth(1).click();
  await expect(history.getByRole("button").nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#ai-digest").getByText("Computed")).toBeVisible();
  await screenCheck(page);
  await page.getByRole("link", { name: "Open catalog" }).click();
  await page.waitForURL(/\/catalog/);
  await page.goto("/ai/digests?kind=weekly");
  await expect(page.getByRole("link", { name: "Weekly" })).toHaveAttribute("aria-current", "page");
  await screenCheck(page);
});

test("forecast: free math-only run, explained run for 2 credits, and an unsent draft purchase order", async ({ page }) => {
  await signIn(page, "ops", "/ai");
  await expect(page.getByRole("heading", { level: 1, name: "Demand Forecast & Reorder" })).toBeVisible();
  const used = await creditsUsed();
  await page.getByRole("radio", { name: "Math-Only Forecast (0 credits)" }).check();
  await page.getByRole("button", { name: "Run forecast" }).click();
  await page.waitForURL(/\/ai\?run=/);
  const mathRun = page.url();
  const result = page.getByRole("region", { name: "Next 30 days" });
  await expect(result.getByText("Computed")).toBeVisible();
  expect(await creditsUsed()).toBe(used);

  await page.getByRole("radio", { name: "Include AI Explanations (2 credits)" }).check();
  await page.getByRole("button", { name: "Run forecast" }).click();
  await page.waitForURL((url) => /\/ai\?run=/.test(url.href) && url.href !== mathRun);
  await expect(result.getByText("Simulated")).toBeVisible();
  expect(await creditsUsed()).toBe(used + 2);
  await page.getByLabel("Search SKU, name or supplier").fill(sku);
  const row = page.getByRole("row").filter({ hasText: `Phase 9 bottle ${tag}` });
  await expect(row).toContainText("Order soon");
  await expect(row.getByRole("cell", { name: "32", exact: true })).toBeAttached(); // 1 a day x (5 + 30 + 7) - 10 in stock
  await screenCheck(page);

  await page.getByRole("button", { name: `Create Draft PO: ${supplier} (1 SKU)` }).click();
  await expect(dialog(page).getByText("Creates a Draft PO — never auto-sent to suppliers")).toBeVisible();
  await screenCheck(page);
  await dialog(page).getByRole("button", { name: "Create Draft PO" }).click();
  await expect(dialog(page).getByText(/It has not been sent\./)).toBeVisible();
  await dialog(page).getByRole("link", { name: "Open draft PO" }).click();
  await page.waitForURL(/\/procurement\?poId=/);
  const poId = new URL(page.url()).searchParams.get("poId")!;
  await expect(dialog(page).getByText("Draft", { exact: true })).toBeVisible();
  await expect(dialog(page).getByRole("button", { name: "Send to supplier" })).toBeVisible();
  await screenCheck(page);
  const [po] = await db((sql) => sql<{ status: string; sent: boolean; qty: string }[]>`
    select o.status, o.sent_at is not null as sent, i.quantity_ordered::float8::text as qty from public.purchase_orders o join public.purchase_order_items i on i.purchase_order_id = o.id where o.id = ${poId}`);
  expect(po).toEqual({ status: "draft", sent: false, qty: "32" });
});

test("cross-listing: AI draft is reviewed, copied and applied to an unsaved form", async ({ page }) => {
  await signIn(page, "ops", "/integrations?connector=amazon_in");
  const connect = dialog(page);
  await expect(connect.getByRole("button", { name: "Connect channel" })).toBeVisible();
  if ((await connect.getByLabel("Connection mode").count()) > 0) await connect.getByLabel("Connection mode").selectOption("sandbox");
  await connect.getByRole("button", { name: "Connect channel" }).click();
  // Closes on success; an alert means the sandbox connection already exists.
  await expect.poll(async () => (await connect.count()) === 0 || (await connect.getByRole("alert").count()) > 0).toBe(true);

  const listings = () => db(async (sql) => (await sql`select 1 from public.channel_listings where tenant_id = ${TENANT_ONE} and product_id = ${productId}`).length);
  await page.goto("/integrations/listings");
  await page.getByRole("button", { name: "Create & publish" }).click();
  const wizard = dialog(page);
  await wizard.getByRole("combobox").first().fill(sku);
  await wizard.getByRole("option").filter({ hasText: `Phase 9 bottle ${tag}` }).getByRole("button").click();
  await wizard.getByRole("button", { name: "Continue" }).click();
  await wizard.getByRole("listitem").filter({ hasText: /Amazon/ }).filter({ hasText: "Sandbox" }).getByRole("checkbox").first().check();
  await wizard.getByRole("button", { name: "Continue" }).click();
  const used = await creditsUsed();
  await wizard.getByRole("button", { name: "AI Generate & Map (1 credit)" }).click();
  await expect(wizard.getByText("Review the draft")).toBeVisible();
  await expect(wizard.getByText("Simulated")).toBeVisible();
  expect(await creditsUsed()).toBe(used + 1);
  await screenCheck(page);
  await wizard.getByRole("button", { name: "Copy" }).first().click();
  await expect(page.getByText("Copied.")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("Phase 9 bottle");
  await wizard.getByRole("button", { name: "Apply selected" }).click();
  await expect(wizard.getByText("Applied. Continue to check the attributes.")).toBeVisible();
  const drafted = `Acme Phase 9 bottle ${tag} | Kitchen`;
  await expect.poll(() => wizard.locator("input").evaluateAll((all) => all.map((i) => (i as HTMLInputElement).value))).toContain(drafted);
  await wizard.getByRole("button", { name: "Continue" }).click();
  await expect.poll(() => wizard.locator("input").evaluateAll((all) => all.map((i) => (i as HTMLInputElement).value))).toContain("732393");
  expect(await listings()).toBe(0);

  // The last step is reached by saving or publishing only, and a draft can be saved again.
  await expect(wizard.getByRole("button", { name: "Continue" })).toHaveCount(0);
  await wizard.getByRole("button", { name: "Save draft" }).click();
  await expect(wizard.getByText("Drafts saved.")).toBeVisible();
  await expect(wizard.getByText("Draft saved", { exact: true })).toBeVisible();
  await expect(wizard.getByText("Listing jobs have been queued.")).toHaveCount(0);
  await screenCheck(page);
  await wizard.getByRole("button", { name: "Close" }).first().click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Create & publish" }).click();
  await wizard.getByRole("combobox").first().fill(sku);
  await wizard.getByRole("option").filter({ hasText: `Phase 9 bottle ${tag}` }).getByRole("button").click();
  await wizard.getByRole("button", { name: "Continue" }).click();
  await wizard.getByRole("listitem").filter({ hasText: /Amazon/ }).filter({ hasText: "Sandbox" }).getByRole("checkbox").first().check();
  await db((sql) => sql`update public.sku_mappings set buffer_stock = 5 where tenant_id = ${TENANT_ONE} and product_id = ${productId}`);
  await wizard.getByRole("button", { name: "Continue" }).click();
  await wizard.getByRole("button", { name: "Continue" }).click();
  await wizard.getByRole("button", { name: "Save draft" }).click();
  await expect(wizard.getByText("Existing draft updated")).toBeVisible();
  expect(await listings()).toBe(1);
  // The untouched buffer field leaves the SKU's safety stock alone.
  expect(await db(async (sql) => (await sql<{ b: number }[]>`select buffer_stock as b from public.sku_mappings where tenant_id = ${TENANT_ONE} and product_id = ${productId}`)[0]!.b)).toBe(5);
});

test("supplier bill: price increase is highlighted, the form is filled but not saved, item codes follow the supplier", async ({ page }) => {
  // The simulator starts at a line chosen by the file's hash: write a file that puts our SKU on the dearer first line.
  const skus = await db((sql) => sql<{ sku: string }[]>`select sku from public.products where tenant_id = ${TENANT_ONE} and deleted_at is null and not is_bundle order by sku limit 20`);
  const index = skus.findIndex((p) => p.sku === sku);
  expect(index).toBeGreaterThanOrEqual(0);
  let bytes = Buffer.alloc(0);
  for (let i = 0; bytes.length === 0; i += 1) {
    const candidate = Buffer.from(`%PDF-1.4\n% ${tag} ${i}\n`);
    if (seededInt(createHash("sha256").update(candidate).digest("hex"), skus.length) === index) bytes = candidate;
  }
  const orders = () => db(async (sql) => Number((await sql<{ n: string }[]>`select count(*) as n from public.purchase_orders where tenant_id = ${TENANT_ONE}`)[0]!.n));
  const before = await orders();

  await signIn(page, "ops", "/procurement");
  await page.getByRole("button", { name: "New purchase order" }).click();
  const drawer = dialog(page);
  await drawer.getByLabel("Supplier", { exact: true }).selectOption({ label: supplier });
  await expect(drawer.getByRole("heading", { name: "Scan Supplier Bill (OCR — 3 credits)" })).toBeVisible();
  // The type the browser reports is not trusted: the server reads the first bytes.
  await drawer.getByLabel("Bill file (PDF or photo)").setInputFiles({ name: "bill.pdf", mimeType: "application/pdf", buffer: Buffer.from("<html>not a bill</html>") });
  await drawer.getByRole("button", { name: "Scan bill (3 credits)" }).click();
  await expect(drawer.getByText("Use a PDF, JPEG, PNG or WebP file.")).toBeVisible();

  const used = await creditsUsed();
  await drawer.getByLabel("Bill file (PDF or photo)").setInputFiles({ name: "bill.pdf", mimeType: "application/pdf", buffer: bytes });
  await drawer.getByRole("button", { name: "Scan bill (3 credits)" }).click();
  await expect(drawer.getByRole("heading", { name: "Read from the bill" })).toBeVisible();
  expect(await creditsUsed()).toBe(used + 3);
  await expect(drawer.getByText("Some prices went up. They are highlighted below.")).toBeVisible();
  const line = drawer.getByRole("listitem").filter({ hasText: `Phase 9 bottle ${tag}` });
  // Catalog cost 100 and supplier price 90, both billed at 112.
  await expect(line.getByText("(+12%)")).toBeVisible();
  await expect(line.getByText("(+24.4%)")).toBeVisible();
  await expect(line.getByText("Up 10% or more").first()).toBeVisible();
  await screenCheck(page);
  await drawer.getByRole("button", { name: /^Apply to Draft PO/ }).click();
  await expect(drawer.getByText("Applied. Review the form below, then save it.")).toBeVisible();
  await expect(drawer.getByLabel("Unit price").first()).toHaveValue("112.00");
  expect(await orders()).toBe(before); // a person still has to save it
  await screenCheck(page);

  await drawer.getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(/poId=/);
  const poId = new URL(page.url()).searchParams.get("poId")!;
  const stored = () => db(async (sql) => (await sql<{ code: string | null; status: string }[]>`
    select i.supplier_sku as code, o.status from public.purchase_order_items i join public.purchase_orders o on o.id = i.purchase_order_id where o.id = ${poId} and i.product_id = ${productId}`)[0]);
  expect(await stored()).toEqual({ code: sku, status: "draft" });

  // Another supplier has other item codes: saving after a change must not keep the old ones.
  const other = `Other Supplier ${tag}`;
  await db((sql) => sql`insert into public.suppliers (tenant_id, name, currency) values (${TENANT_ONE}, ${other}, 'INR')`);
  await page.goto(`/procurement?poId=${poId}`);
  await dialog(page).getByLabel("Supplier", { exact: true }).selectOption({ label: other });
  await dialog(page).getByRole("button", { name: "Save changes" }).click();
  await expect.poll(stored).toEqual({ code: null, status: "draft" });
});

test("usage, billing, admin telemetry and credit grant, help", async ({ page }) => {
  await signIn(page, "admin", "/ai/usage");
  await expect(page.getByRole("heading", { level: 1, name: "AI Usage & Credits" })).toBeVisible();
  await expect(page.getByText(/credits left/).first()).toBeVisible();
  await expect(page.getByText("Simulated on this server. No data goes to a provider.").first()).toBeVisible();
  await screenCheck(page);

  await page.goto("/settings/billing");
  await expect(page.getByText("AI Usage & Credits")).toBeVisible();
  const billing = page.getByText(/^[\d,]+ credits left$/);
  await expect(billing).toBeVisible();
  const left = leftIn(await billing.textContent());
  await screenCheck(page);

  await page.goto("/admin");
  await expect(page.getByText("AI usage this month")).toBeVisible();
  await screenCheck(page);
  await page.goto(`/admin/tenants?tenantId=${TENANT_ONE}`);
  const drawer = dialog(page);
  await drawer.getByLabel("Credits to add").fill("25");
  await drawer.getByLabel("Reason (kept in the action log)").fill(`e2e grant ${tag}`);
  await drawer.getByRole("button", { name: "Grant credits" }).click();
  await expect(drawer.getByText(`Added 25 credits. ${left + 25} left this month.`)).toBeVisible();
  await screenCheck(page);
  const audited = await db(async (sql) => (await sql`select 1 from public.audit_logs where action = 'admin.ai_credits_granted' and metadata->>'reason' = ${`e2e grant ${tag}`}`).length);
  expect(audited).toBe(1);

  await page.goto("/help");
  await expect(page.getByRole("heading", { name: "AI Copilot, Forecasting & Bill OCR" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open AI & forecasts" })).toHaveAttribute("href", "/ai");
  await screenCheck(page);
});

const ROLES: { who: UserKey; chips: string[]; hidden: string[] }[] = [
  { who: "warehouse", chips: ["Which SKUs will run out of stock first?", "Which channels have the highest return rate?"], hidden: ["Which SKUs are losing money after cost and freight?", "Which B2B invoices are overdue?"] },
  { who: "viewer", chips: ["Which SKUs will run out of stock first?", "Which channels have the highest return rate?"], hidden: ["Which SKUs are losing money after cost and freight?", "Which couriers billed more than the booked freight?"] },
  { who: "sales", chips: ["Which B2B invoices are overdue?", "What does the quotation pipeline look like by status?"], hidden: ["Which SKUs are losing money after cost and freight?", "Which SKUs will run out of stock first?"] },
];

for (const { who, chips, hidden } of ROLES) {
  test(`${who}: Copilot within the role's data only; no forecasts, digests, usage or bill scan`, async ({ page, consoleGuard }) => {
    consoleGuard.allow(/403/);
    await signIn(page, who, "/dashboard");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await expect(page.getByText("AI anomaly digest")).toHaveCount(0);
    const drawer = await openCopilot(page);
    for (const name of chips) await expect(drawer.getByRole("button", { name })).toBeVisible();
    for (const name of hidden) await expect(drawer.getByRole("button", { name })).toHaveCount(0);
    await askIn(drawer, "Which SKUs make the most profit?");
    await expect(drawer.getByText("Your role does not include the data needed to answer this.")).toBeVisible();
    await expect(drawer.getByRole("table")).toHaveCount(0);
    // The model asks for a view outside the role: OM094.
    await askIn(drawer, "[sandbox:forbidden]");
    await expect(drawer.getByRole("alert")).toContainText("Your role can't query that data.");
    await screenCheck(page);

    for (const path of ["/ai", "/ai/digests", "/ai/usage"]) expect((await page.goto(path))!.status(), path).toBe(403);
    await page.goto("/procurement");
    await expect(page.getByText(/Scan Supplier Bill/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New purchase order" })).toHaveCount(0);
  });
}

test("an anonymous visitor is sent to sign-in from every AI screen", async ({ page }) => {
  for (const path of ["/ai", "/ai/digests", "/ai/usage"]) {
    const response = await page.request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBe(307);
    expect(response.headers().location).toContain(`/sign-in?next=${encodeURIComponent(path)}`);
  }
});
