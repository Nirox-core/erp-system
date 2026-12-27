import type { Browser, Page } from "@playwright/test";
import postgres from "postgres";

import { expect as baseExpect, expectNoHorizontalOverflow, screenCheck, signIn, test } from "./fixtures";

/**
 * Phase 6.6: virtual combos / bundles. One CSV batch creates components + combos, availability is virtual in
 * Catalog / Product drawer / Inventory / pickers, POS and orders explode to components, RTO grades per component,
 * and no cost or margin reaches sales rep, warehouse, viewer or the public quote portal.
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
const RUN = Date.now().toString(36).toUpperCase();
/** Component costs; 41.37 + 62.19 = 103.56 is csku1's derived cost. None may reach a non-cost role or a buyer. */
const COST_A = "41.37";
const COST_B = "62.19";
const INTERNAL = /(?<!\d:)(?:41\.37|62\.19|103\.56)|cost_price|costPrice|componentCost|effectiveCost|margin_pct|marginPct|net margin|\bcost price\b/i;

/** Staff pages ship the whole message catalogue ("Cost price" labels), so check data values and DTO keys only. A clock time (13:39:41.376Z) is not a cost. */
const STAFF_INTERNAL = /(?<!\d:)(?:41\.37|62\.19|103\.56)|costPrice\\*"|componentCost\\*"|effectiveCost\\*"|marginPct\\*"/;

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

async function openPublic(browser: Browser, page: Page, path: string) {
  const context = await browser.newContext({ viewport: page.viewportSize(), baseURL: new URL(page.url()).origin });
  const buyer = await context.newPage();
  const problems: string[] = [];
  buyer.on("console", (m) => {
    if (m.type() === "error" || /hydrat|did not match/i.test(m.text())) problems.push(m.text());
  });
  buyer.on("pageerror", (e) => problems.push(e.message));
  const response = await buyer.goto(path);
  return { buyer, context, problems, response: response! };
}

test.describe("virtual combos (tenant admin)", () => {
  test.describe.configure({ mode: "serial" });

  let tag = "";
  let ex = "";
  let a = "";
  let b = "";
  let c1 = "";
  let c2 = "";
  const ids: Record<string, string> = {};
  let orderId = "";
  let quoteLink = "";

  const avail = (sku: string) =>
    db(async (sql) => {
      const rows = await sql<{ q: string | null }[]>`
        select sum(s.available)::text as q from public.stock_balances s
        join public.products p on p.id = s.product_id where p.sku = ${sku} and p.tenant_id = ${TENANT_ONE}`;
      return Number(rows[0]?.q ?? 0);
    });
  const damaged = (sku: string) =>
    db(async (sql) => {
      const rows = await sql<{ q: string | null }[]>`
        select sum(s.damaged)::text as q from public.stock_balances s
        join public.products p on p.id = s.product_id where p.sku = ${sku} and p.tenant_id = ${TENANT_ONE}`;
      return Number(rows[0]?.q ?? 0);
    });

  test.beforeAll(async ({}, info) => {
    tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    ex = `EX66-${tag}`;
    a = `PA66-${tag}`;
    b = `PB66-${tag}`;
    c1 = `CS1-66-${tag}`;
    c2 = `CS2-66-${tag}`;
  });

  async function importCsv(page: Page, csv: string, done: RegExp) {
    await page.goto("/catalog");
    await page.getByRole("button", { name: "Import CSV" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel(/CSV file/).setInputFiles({ name: "import.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await drawer.getByRole("button", { name: "Run dry-run preview" }).click();
    await expect(drawer.getByText("Dry-run preview")).toBeVisible();
    await drawer.getByRole("button", { name: "Confirm import" }).click();
    await expect(drawer.getByText(done)).toBeVisible({ timeout: 90_000 });
    await expectNoHorizontalOverflow(page);
  }

  test("one CSV batch: components + combos + an existing-SKU stock-only row", async ({ page }) => {
    await signIn(page, "admin", "/catalog");
    const head = "sku,name,selling_price,cost_price,stock_qty,bundle_items";
    await importCsv(page, [head, `${ex},E2E existing,30,10,3,`].join("\n"), /Import complete/);

    await importCsv(
      page,
      [
        head,
        `${a},E2E Part A,80,${COST_A},10,`,
        `${b},E2E Part B,120,${COST_B},5,`,
        `${c1},E2E Combo One,500,,,${a}:1|${b}:1`,
        `${c2},E2E Combo Two,200,,,${a}:2`,
        `${ex},,,,4,`,
      ].join("\n"),
      /Import complete/
    );

    expect(await avail(ex)).toBe(7);
    expect(await avail(a)).toBe(10);
    expect(await avail(b)).toBe(5);
    const state = await db(async (sql) => {
      const products = await sql<{ id: string; sku: string; is_bundle: boolean; rows: number }[]>`
        select p.id, p.sku, p.is_bundle, (select count(*)::int from public.stock_balances s where s.product_id = p.id) as rows
        from public.products p where p.tenant_id = ${TENANT_ONE} and p.sku in (${a}, ${b}, ${c1}, ${c2}, ${ex})`;
      const recipe = await sql<{ bundle: string; comp: string; qty: string }[]>`
        select bp.sku as bundle, cp.sku as comp, i.quantity::text as qty from public.product_bundle_items i
        join public.products bp on bp.id = i.bundle_product_id join public.products cp on cp.id = i.component_product_id
        where bp.sku in (${c1}, ${c2}) order by bp.sku, cp.sku`;
      return { products, recipe };
    });
    for (const p of state.products) ids[p.sku] = p.id;
    for (const sku of [c1, c2]) {
      const p = state.products.find((x) => x.sku === sku)!;
      expect(p.is_bundle).toBe(true);
      expect(p.rows).toBe(0);
    }
    expect(state.recipe.map((r) => `${r.bundle}:${r.comp}:${Number(r.qty)}`)).toEqual(
      [`${c1}:${a}:1`, `${c1}:${b}:1`, `${c2}:${a}:2`].sort()
    );
  });

  test("virtual availability in Catalog, drawer, Inventory and pickers; no nested combos", async ({ page }) => {
    await signIn(page, "admin", `/catalog?section=products&q=${c1}`);
    // csku1 = min(10/1, 5/1) = 5 ; csku2 = floor(10/2) = 5
    for (const sku of [c1, c2]) {
      await page.goto(`/catalog?section=products&q=${sku}`);
      const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: sku, exact: true }) });
      await expect(row).toContainText("Product");
      await expect(row).toContainText(/(?<!\d)5(?!\d)/);
      await expect(row).toContainText("From items");
    }
    await screenCheck(page);

    await page.goto(`/catalog?productId=${ids[c1]}`);
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("tab", { name: "Inventory" }).click();
    await expect(drawer.getByText("Calculated from its items").first()).toBeVisible();
    await expect(drawer.getByRole("row").filter({ hasText: "Calculated from its items" }).first()).toContainText(/(?<!\d)5(?!\d)/);
    // Admin sees the derived cost; it is checked in the role test that others do not.
    await drawer.getByRole("tab", { name: /Details|Overview/ }).first().click().catch(() => undefined);

    // Components cannot be a combo or the combo itself (and already-chosen parts are hidden).
    const component = drawer.getByRole("combobox", { name: "Add item to this product" }).first();
    await expect(component).toBeVisible({ timeout: 30_000 });
    await component.fill(c2);
    await expect(drawer.getByText("No matching SKUs.")).toBeVisible({ timeout: 30_000 });
    await component.fill(c1);
    await expect(drawer.getByRole("option").filter({ hasText: c1 })).toHaveCount(0);
    await component.fill(ex);
    await expect(drawer.getByRole("option").filter({ hasText: ex })).toBeVisible({ timeout: 30_000 });
    await expectNoHorizontalOverflow(page);

    await page.goto("/inventory");
    const panel = page.locator("section").filter({ hasText: "Products made from items" }).first();
    await expect(panel).toBeVisible();
    for (const sku of [c1, c2]) await expect(panel.getByRole("row").filter({ hasText: sku })).toContainText(/(?<!\d)5(?!\d)/);
    await screenCheck(page);

    // Pickers accept combos with an accurate virtual availability.
    await page.goto("/orders");
    await page.getByRole("button", { name: "New order" }).click();
    const create = page.getByRole("dialog");
    await create.getByLabel("Add SKU").fill(c1);
    const option = create.getByRole("option").filter({ hasText: c1 });
    await expect(option).toBeVisible({ timeout: 30_000 });
    await expect(option).toContainText("Product");
    await expect(option).toContainText(/(?<!\d)5(?!\d)/);
  });

  test("POS: 1x csku2 sells as one receipt line and consumes 2x component A", async ({ page }) => {
    await signIn(page, "admin", "/pos");
    const code = `E66-${tag}`.slice(0, 20);
    const register = page.locator("form").filter({ has: page.getByRole("button", { name: "New register" }) });
    await register.getByLabel("Code", { exact: true }).fill(code);
    await register.getByLabel("Name", { exact: true }).fill("E2E combo till");
    await page.getByRole("button", { name: "New register" }).click();
    await expect(page.getByText("Register created.")).toBeVisible({ timeout: 30_000 });
    await page.getByLabel("Register", { exact: true }).selectOption({ label: `${code} — E2E combo till` });
    await page.getByRole("button", { name: "Open session" }).click();
    await expect(page.getByText(/^Session open/).first()).toBeVisible({ timeout: 30_000 });

    const scan = page.getByLabel("SKU or barcode");
    await scan.fill(c2);
    await scan.press("Enter");
    await expect(page.getByLabel("Quantity", { exact: true })).toHaveValue("1", { timeout: 30_000 });
    await page.getByLabel("Amount").first().fill("200");
    await page.getByLabel("Tendered").fill("200");
    await page.getByRole("button", { name: "Checkout" }).click();
    const receipt = page.getByTestId("pos-receipt");
    await expect(receipt).toBeVisible({ timeout: 60_000 });
    await expect(receipt).toContainText("E2E Combo Two");
    await expect(receipt).not.toContainText("E2E Part A");
    await screenCheck(page);

    expect(await avail(a)).toBe(8);
    await page.goto(`/catalog?section=products&q=${c2}`);
    const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: c2, exact: true }) });
    await expect(row).toContainText(/(?<!\d)4(?!\d)/);
  });

  test("order for csku1: one line, component snapshot survives a recipe edit, picklist, quote and no cost leak", async ({ page, browser }) => {
    await signIn(page, "admin", "/orders");
    await page.getByRole("button", { name: "New order" }).click();
    const create = page.getByRole("dialog");
    await create.getByLabel("Add SKU").fill(c1);
    await create.getByLabel("Add SKU").press("Enter");
    await expect(create.getByText(new RegExp(`${c1} · `))).toBeVisible({ timeout: 30_000 });
    await create.getByLabel("Customer name").fill(`Combo buyer ${tag}`);
    await create.getByLabel("Confirm and reserve stock").check();
    await create.getByRole("button", { name: "Create order" }).click();
    await page.waitForURL(/orderId=/, { timeout: 60_000 });
    orderId = new URL(page.url()).searchParams.get("orderId")!;

    const detail = page.getByRole("dialog");
    await expect(detail.getByText(/Includes:/)).toBeVisible({ timeout: 30_000 });
    await expect(detail.getByText(new RegExp(`${a}`)).first()).toBeVisible();
    expect(await detail.getByText(c1, { exact: false }).count()).toBeGreaterThan(0);
    await screenCheck(page);

    const lines = await db(
      (sql) => sql<{ n: number }[]>`select count(*)::int as n from public.order_items where order_id = ${orderId}`
    );
    expect(lines[0].n).toBe(1);

    // Editing the recipe afterwards must not change the order's frozen components.
    await db(async (sql) => {
      await sql`update public.product_bundle_items set quantity = 2 where bundle_product_id = ${ids[c1]} and component_product_id = ${ids[b]}`;
    });
    const snap = await db(
      (sql) => sql<{ sku: string; q: string }[]>`select sku, total_component_qty::text as q from public.order_item_components
        where order_id = ${orderId} order by sku`
    );
    expect(snap.map((s) => `${s.sku}:${Number(s.q)}`)).toEqual([`${a}:1`, `${b}:1`].sort());
    await db(async (sql) => {
      await sql`update public.product_bundle_items set quantity = 1 where bundle_product_id = ${ids[c1]} and component_product_id = ${ids[b]}`;
    });

    await page.goto(`/orders?orderId=${orderId}`);
    const picklist = await page.getByRole("dialog").getByRole("link", { name: "Pick list" }).getAttribute("href");
    const pdf = await page.request.get(picklist!);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()["content-type"]).toBe("application/pdf");

    // Quote builder: combo line with a virtual badge; buyer portal and PDF carry no internal figures.
    await page.goto("/quotations?new=1");
    const quote = page.getByRole("dialog");
    await quote.getByLabel("Buyer name").fill(`Combo quote ${tag}`);
    await quote.getByLabel("Add product").fill(c1);
    await quote.getByLabel("Add product").press("Enter");
    await expect(quote.getByText(/Available\s*4/)).toBeVisible({ timeout: 30_000 });
    await quote.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL(/quotationId=/, { timeout: 60_000 });
        const send = quote.getByRole("button", { name: "Send and copy link" });
    if (!(await send.isVisible().catch(() => false))) {
      await quote.getByRole("button", { name: "Submit for approval" }).click();
      await quote.getByRole("button", { name: "Approve margin" }).click({ timeout: 60_000 });
    }
    await expect(send).toBeVisible({ timeout: 60_000 });
    await send.click();
    const link = quote.getByText(/^\/quote\//);
    await expect(link).toBeVisible({ timeout: 60_000 });
    quoteLink = (await link.textContent())!.trim();

    const portal = await openPublic(browser, page, quoteLink);
    expect(await portal.response.text()).not.toMatch(INTERNAL);
    expect(await portal.buyer.content()).not.toMatch(INTERNAL);
    expect(await portal.buyer.content()).not.toContain(a);
    const qpdf = await portal.buyer.request.get(`${quoteLink}/pdf`);
    expect(qpdf.status()).toBe(200);
    expect((await qpdf.body()).toString("latin1")).not.toMatch(INTERNAL);
    expect(portal.problems).toEqual([]);
    await portal.context.close();

    // Sales rep: combo is quotable, derived cost and margin never render.
    await page.context().clearCookies();
    await signIn(page, "sales", "/quotations?new=1");
    const repDrawer = page.getByRole("dialog");
    await repDrawer.getByLabel("Buyer name").fill(`Rep combo ${tag}`);
    await repDrawer.getByLabel("Add product").fill(c1);
    await repDrawer.getByLabel("Add product").press("Enter");
    await expect(repDrawer.getByText(/Resolved: /)).toBeVisible({ timeout: 30_000 });
    expect(await repDrawer.innerText()).not.toMatch(STAFF_INTERNAL);
    await repDrawer.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL(/quotationId=/, { timeout: 60_000 });
    expect(await page.content()).not.toMatch(STAFF_INTERNAL);
    await page.goto(`/catalog?productId=${ids[c1]}`);
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 60_000 });
    expect(await page.content()).not.toMatch(STAFF_INTERNAL);
    await screenCheck(page);
  });

  test("RTO of csku1: A Good + B Damaged, mode exclusivity, stock buckets", async ({ page }) => {
    await signIn(page, "admin", `/orders?orderId=${orderId}`);
    const detail = page.getByRole("dialog");
    for (const status of ["packed", "shipped"]) {
      await detail.getByLabel("Move to").selectOption(status);
      await detail.getByRole("button", { name: "Update status" }).click();
      await expect(detail.getByText("Status updated.")).toBeVisible({ timeout: 30_000 });
      await expect(detail.getByRole("button", { name: "Update status" })).toBeEnabled({ timeout: 30_000 });
    }
    const awb = `E66-${tag}`;
    await db(
      (sql) => sql`insert into public.shipments (tenant_id, order_id, route, provider, status, awb)
        values (${TENANT_ONE}, ${orderId}, 'manual', 'manual_transport', 'rto_in_transit', ${awb})`
    );
    const aBefore = await avail(a);
    const bBefore = await avail(b);
    const bDamagedBefore = await damaged(b);

    await page.goto("/logistics/rto");
    const scan = page.getByLabel("Scan or enter AWB");
    await scan.fill(awb);
    await scan.press("Enter");
    await expect(page.getByText("Product", { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    // Per-component grading is the default for a combo line.
    const goodA = page.getByLabel(`Restock (available) ${a}`);
    await expect(goodA).toBeVisible();
    await goodA.fill("1");
    // Whole-set mode clears component quantities; switching back starts empty (never both at once).
    await page.getByRole("button", { name: "Grade whole sets" }).click();
    await expect(page.getByLabel(`Restock (available) ${a}`)).toHaveCount(0);
    await page.getByRole("button", { name: "Grade per item" }).click();
    await expect(page.getByLabel(`Restock (available) ${a}`)).toHaveValue("0");
    // Over-receiving is blocked client-side.
    await page.getByLabel(`Restock (available) ${a}`).fill("2");
    await expect(page.getByRole("button", { name: "Receive return" })).toBeDisabled();
    await page.getByLabel(`Restock (available) ${a}`).fill("1");
    await page.getByLabel(`Damaged ${b}`).fill("1");
    await screenCheck(page);
    await page.getByRole("button", { name: "Receive return" }).click();
    await expect(page.getByText("Return received.")).toBeVisible({ timeout: 30_000 });

    expect(await avail(a)).toBe(aBefore + 1);
    expect(await avail(b)).toBe(bBefore);
    expect(await damaged(b)).toBe(bDamagedBefore + 1);
  });

  test("warehouse, viewer and sales rep never receive component or combo cost", async ({ page }) => {
    // Positive control: the same check must see cost on the admin's page, or the negative checks prove nothing.
    await signIn(page, "admin", `/catalog?productId=${ids[c1]}`);
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 60_000 });
    expect(await page.content()).toMatch(STAFF_INTERNAL);
    for (const role of ["warehouse", "viewer", "sales"] as const) {
      await page.context().clearCookies();
      await signIn(page, role, "/inventory");
      if (!/\/inventory/.test(page.url())) {
        // Role has no inventory page; the catalog still must not leak cost.
        await page.goto("/catalog");
      }
      expect(await page.content(), `${role} /inventory or /catalog`).not.toMatch(STAFF_INTERNAL);
      await page.goto(`/catalog?productId=${ids[c1]}`);
      expect(await page.content(), `${role} combo drawer`).not.toMatch(STAFF_INTERNAL);
      await expectNoHorizontalOverflow(page);
    }
  });
});
