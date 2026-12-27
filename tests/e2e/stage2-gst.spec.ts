import { readFile } from "node:fs/promises";

import type { Download, Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

/** Stage 2: GSTR-1 exports, marketplace tax lines, e-way bills, 0% categories and the 1 April prefix reminder. */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const RUN = Date.now().toString(36).toUpperCase();
/** The exports go by the workspace's day, which is ahead of UTC until 05:30. */
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
type Json = Record<string, unknown>;

async function db<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  // Provided by scripts/local-env.mjs, which refuses non-loopback hosts.
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    throw new Error("Run through `node scripts/local-env.mjs` against the local stack.");
  }
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

const SELLER = { name: "Founder", legal_name: "Founder Retail Private Limited", tax_id: "27AAPFU0939F1ZV", home_region: "27", address: { line1: "Plot 4, MIDC", city: "Mumbai", region: "MH", postal_code: "400093", country_code: "IN" } };
const BUYER = { name: "Kaveri Traders", tax_id: "29AAGCB7383J1Z4", shipping_address: { line1: "12 Residency Road", city: "Bengaluru", region: "KA", postal_code: "560025", country_code: "IN" } };

/** One issued ERP invoice (18% IGST, Maharashtra to Karnataka) on its own order. */
async function erpInvoice(number: string, taxable: number): Promise<{ invoiceId: string; orderId: string }> {
  const tax = (taxable * 18) / 100;
  return db(async (sql) => {
    const [order] = await sql<{ id: string }[]>`
      insert into public.orders (tenant_id, order_number, channel, status, currency, subtotal, tax_total, grand_total, customer_name, placed_at)
      values (${TENANT_ONE}, ${`SO-${number}`}, 'manual', 'confirmed', 'INR', ${taxable}, ${tax}, ${taxable + tax}, 'Kaveri Traders', now()) returning id`;
    await sql`
      insert into public.order_items (tenant_id, order_id, line_no, name, quantity, unit_price, taxable_value, tax_rate, tax_amount, line_total)
      values (${TENANT_ONE}, ${order!.id}, 1, 'GST tee', 100, ${taxable / 100}, ${taxable}, 18, ${tax}, ${taxable + tax})`;
    const [invoice] = await sql<{ id: string }[]>`
      insert into public.invoices (tenant_id, order_id, invoice_number, invoice_type, status, source, currency, subtotal, tax_total, grand_total,
        supply_type, tax_regime, place_of_supply, buyer, seller, issued_at)
      values (${TENANT_ONE}, ${order!.id}, ${number}, 'tax_invoice', 'issued', 'erp', 'INR', ${taxable}, ${tax}, ${taxable + tax},
        'inter_state', 'IN_GST', '29', ${sql.json(BUYER)}, ${sql.json(SELLER)}, now()) returning id`;
    await sql`
      insert into public.invoice_items (tenant_id, invoice_id, line_no, description, hsn_sac, uom, quantity, unit_price, taxable_value, tax_rate, tax_amount, line_total, tax_components)
      values (${TENANT_ONE}, ${invoice!.id}, 1, 'GST tee', '6109', 'ea', 100, ${taxable / 100}, ${taxable}, 18, ${tax}, ${taxable + tax},
        ${sql.json([{ code: "IGST", rate: 18, amount: tax }])})`;
    return { invoiceId: invoice!.id, orderId: order!.id };
  });
}

const channelInvoice = (number: string, status: "none" | "verified" | "rejected", error: string | null = null) =>
  db(async (sql) => {
    const [row] = await sql<{ id: string }[]>`
      insert into public.invoices (tenant_id, invoice_number, invoice_type, status, source, channel, external_invoice_id, currency, subtotal, tax_total, grand_total, issued_at, tax_lines_status, tax_lines_error)
      values (${TENANT_ONE}, ${number}, 'tax_invoice', 'issued', 'marketplace', 'amazon', ${number}, 'INR', 100, 18, 118, now(), ${status}, ${error}) returning id`;
    return row!.id;
  });

const text = async (download: Download) => readFile((await download.path())!, "utf8");

/** Downloads one section for today through the panel. */
async function exportKind(page: Page, kind: string): Promise<string> {
  const form = page.locator('form[action="/invoices/export"]');
  await form.getByLabel("Section").selectOption(kind);
  await form.getByLabel("From", { exact: true }).fill(today);
  await form.getByLabel("To", { exact: true }).fill(today);
  const waiting = page.waitForEvent("download");
  await form.getByRole("button", { name: "Download CSV" }).click();
  const download = await waiting;
  expect(download.suggestedFilename()).toBe(`${kind}${kind === "register" ? "-generic" : ""}-${today}-${today}.csv`);
  return text(download);
}

test.describe("stage 2 GST", () => {
  let tag: string;
  let big: { invoiceId: string; orderId: string };
  let shared: { invoiceId: string; orderId: string };
  let small: { invoiceId: string; orderId: string };
  const channel: Record<string, string> = {};

  test.beforeAll(async ({}, info) => {
    // GST numbers have at most 16 characters.
    tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN.slice(-6)}`;
    big = await erpInvoice(`E2G/${tag}/1`, 50_000);
    shared = await erpInvoice(`E2G/${tag}/2`, 80_000);
    small = await erpInvoice(`E2G/${tag}/3`, 1_000);
    channel.none = await channelInvoice(`CH-${tag}-NONE`, "none");
    channel.rejected = await channelInvoice(`CH-${tag}-REJ`, "rejected", "tax_split");
    channel.verified = await channelInvoice(`CH-${tag}-OK`, "verified");
  });
  test.afterAll(() =>
    db(async (sql) => {
      const orders = [big, shared, small].filter(Boolean).map((x) => x.orderId);
      await sql`delete from public.invoices where tenant_id = ${TENANT_ONE} and (invoice_number like ${`E2G/${tag}/%`} or invoice_number like ${`CH-${tag}-%`})`;
      await sql`delete from public.order_items where order_id in ${sql(orders)}`;
      await sql`delete from public.orders where id in ${sql(orders)}`;
    })
  );

  test("India admin exports the new GSTR-1 tables and learns which documents are missing", async ({ page }) => {
    await signIn(page, "admin", "/invoices");
    await page.getByRole("button", { name: "Export", exact: true }).click();
    const values = await page.getByLabel("Section", { exact: true }).locator("option").evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).value));
    expect(values).toEqual(["gstr1_b2b", "gstr1_b2cl", "gstr1_b2cs", "gstr1_cdnr", "gstr1_cdnur", "gstr1_nil", "gstr1_hsn_b2b", "gstr1_hsn_b2c", "gstr1_docs", "register"]);

    const notice = page.getByText(/missing from this file, because the channel sent no usable tax lines/);
    const hsn = await exportKind(page, "gstr1_hsn_b2b");
    expect(hsn).toMatch(/HSN/);
    expect(hsn).toContain("6109");
    await expect(notice).toBeVisible();
    // None, rejected and "verified" without stored lines: three from this run at least.
    expect(Number(/(\d+) marketplace/.exec(await notice.innerText())![1])).toBeGreaterThanOrEqual(3);
    await notice.scrollIntoViewIfNeeded();
    await screenCheck(page);

    const docs = await exportKind(page, "gstr1_docs");
    expect(docs).toContain(`E2G/${tag}/`);
    expect(docs).not.toContain(`CH-${tag}`);
    await expect(notice).toHaveCount(0);
    expect((await exportKind(page, "gstr1_hsn_b2c")).split("\r\n")[0]).toMatch(/HSN/);
    expect(await exportKind(page, "gstr1_nil")).toMatch(/exempt/i);
    expect(await exportKind(page, "register")).toContain(`E2G/${tag}/1`);
    await expect(notice).toBeVisible();
  });

  test("a marketplace invoice says whether its tax lines were usable", async ({ page }) => {
    await signIn(page, "admin", `/invoices?invoiceId=${channel.rejected}`);
    const card = page.getByRole("dialog").getByRole("region", { name: "Tax lines from the channel" });
    await expect(card.getByText("Rejected", { exact: true })).toBeVisible();
    await expect(card.getByText("CGST, SGST and IGST do not match the supply type.")).toBeVisible();
    await expect(card.getByText(/left out of the GSTR-1 files/)).toBeVisible();
    await expect(page.getByRole("region", { name: /^E-way bill/ })).toHaveCount(0);
    await screenCheck(page);
    await page.goto(`/invoices?invoiceId=${channel.none}`);
    await expect(card.getByText("Not received", { exact: true })).toBeVisible();
    await page.goto(`/invoices?invoiceId=${channel.verified}`);
    await expect(card.getByText("Verified", { exact: true })).toBeVisible();
    await expect(card.getByText(/left out/)).toHaveCount(0);
    await page.goto(`/invoices?invoiceId=${big.invoiceId}`);
    await expect(page.getByRole("dialog").getByText(`E2G/${tag}/1`).first()).toBeVisible();
    await expect(card).toHaveCount(0);
  });

  test("manager: missing fields are named, saved details make a valid NIC file", async ({ page, consoleGuard }) => {
    consoleGuard.allow(/status of (422|409)/);
    await signIn(page, "ops", `/invoices?invoiceId=${big.invoiceId}`);
    const card = page.getByRole("region", { name: /^E-way bill/ });
    await expect(card.getByText("Required", { exact: true })).toBeVisible();
    const download = card.getByRole("button", { name: "Download NIC e-way bill JSON" });
    await download.click();
    await expect(card.getByText("Some details are missing or wrong, so the file was not created.")).toBeVisible();
    await expect(card.getByLabel("Transport mode")).toHaveAttribute("aria-invalid", "true");
    await expect(card.getByLabel("Transport mode")).toBeFocused();
    await expect(card.getByLabel("Distance (km)")).toHaveAttribute("aria-invalid", "true");
    await expect(card.getByText("Required for the e-way bill.")).toHaveCount(2);
    await card.getByLabel("Transport mode").scrollIntoViewIfNeeded();
    await screenCheck(page);

    await card.getByLabel("Transport mode").selectOption("road");
    await card.getByLabel("Distance (km)").fill("9999");
    await card.getByRole("button", { name: "Save transport details" }).click();
    await expect(card.getByText("Enter whole kilometres from 1 to 4,000.")).toBeVisible();
    await card.getByLabel("Distance (km)").fill("980");
    await card.getByLabel("Transporter name").fill("Blue Freight");
    await download.click();
    await expect(card.getByText("Save your changes first. The file only contains saved details.")).toBeVisible();
    await card.getByRole("button", { name: "Save transport details" }).click();
    await expect(page.getByText("Transport details saved.")).toBeVisible({ timeout: 30_000 });
    await download.click();
    await expect(card.getByLabel("Vehicle number")).toHaveAttribute("aria-invalid", "true");

    await card.getByLabel("Vehicle number").fill("mh 12 ab-1234");
    await card.getByLabel("Transporter name").fill("");
    await card.getByRole("button", { name: "Save transport details" }).click();
    await expect(card.getByLabel("Vehicle number")).toHaveValue("MH12AB1234", { timeout: 30_000 });
    const waiting = page.waitForEvent("download");
    await download.click();
    const file = await waiting;
    expect(file.suggestedFilename()).toBe(`eway-bill-E2G_${tag}_1.json`);
    const bill = (JSON.parse(await text(file)) as { billLists: Json[] }).billLists[0]!;
    expect(bill).toMatchObject({ docNo: `E2G/${tag}/1`, vehicleNo: "MH12AB1234", transDistance: "980", totInvValue: 59000, igstValue: 9000, transporterName: "", toPincode: 560025 });

    // A number without a time gets the time of saving, and both can be cleared again.
    await card.getByLabel("E-way bill number").fill("1234 5678 9012");
    await card.getByRole("button", { name: "Save transport details" }).click();
    await expect(card.getByLabel("E-way bill number")).toHaveValue("123456789012", { timeout: 30_000 });
    await expect(card.getByLabel("E-way bill generated at")).toHaveValue(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
    await expect(card.getByText("Number saved")).toBeVisible();
    await page.reload();
    await expect(card.getByLabel("E-way bill number")).toHaveValue("123456789012");
    await expect(card.getByLabel("Transporter name")).toHaveValue("");
    await card.getByLabel("E-way bill number").fill("");
    await card.getByRole("button", { name: "Save transport details" }).click();
    await expect(card.getByLabel("E-way bill generated at")).toHaveValue("", { timeout: 30_000 });

    await page.goto(`/invoices?invoiceId=${small.invoiceId}`);
    await expect(card.getByText("Not required", { exact: true })).toBeVisible();
    await expect(download).toHaveCount(0);
    expect((await page.request.get(`/invoices/${small.invoiceId}/eway-bill`)).status()).toBe(409);
    await screenCheck(page);
  });

  test("warehouse: transport details on the order, no amounts, no file, no overwriting", async ({ page }) => {
    await signIn(page, "warehouse", `/orders?orderId=${shared.orderId}`);
    const drawer = page.getByRole("dialog");
    const card = drawer.getByRole("region", { name: /^E-way bill/ });
    await expect(card.getByText(`E2G/${tag}/2`)).toBeVisible();
    await expect(card.getByText("Required", { exact: true })).toBeVisible();
    await expect(drawer.getByRole("button", { name: /JSON/ })).toHaveCount(0);
    const clean = async () => {
      const seen = `${await drawer.innerText()} ${await page.content()}`;
      // Unit price, taxable value, tax and total of this order, however they are written.
      expect(seen).not.toMatch(/₹\s?\d|\b(800\.0|(80,?000|14,?400|94,?400)(\.\d+)?\b)/);
    };
    await clean();

    await card.getByLabel("Transport mode").selectOption("road");
    await card.getByLabel("Distance (km)").fill("980");
    await card.getByLabel("Vehicle number").fill("ka01mn4321");
    // A manager saves something else in the meantime.
    await db((sql) => sql`update public.invoices set transporter_name = 'Manager Freight' where id = ${shared.invoiceId}`);
    await card.getByRole("button", { name: "Save transport details" }).click();
    await expect(card.getByText("This item changed since you opened it. Reload to see the latest version.")).toBeVisible({ timeout: 30_000 });
    expect((await db((sql) => sql`select vehicle_number, transporter_name from public.invoices where id = ${shared.invoiceId}`))[0]).toEqual({ vehicle_number: null, transporter_name: "Manager Freight" });

    await page.reload();
    await expect(card.getByLabel("Transporter name")).toHaveValue("Manager Freight");
    await card.getByLabel("Transport mode").selectOption("road");
    await card.getByLabel("Distance (km)").fill("980");
    await card.getByLabel("Vehicle number").fill("ka01mn4321");
    await card.getByRole("button", { name: "Save transport details" }).click();
    await expect(card.getByLabel("Vehicle number")).toHaveValue("KA01MN4321", { timeout: 30_000 });
    await clean();
    await card.getByLabel("Vehicle number").scrollIntoViewIfNeeded();
    await screenCheck(page);
    expect((await page.request.get(`/invoices/${shared.invoiceId}/eway-bill`)).status()).toBe(403);
    const [row] = await db((sql) => sql`select vehicle_number, distance_km, transporter_name from public.invoices where id = ${shared.invoiceId}`);
    expect(row).toEqual({ vehicle_number: "KA01MN4321", distance_km: 980, transporter_name: "Manager Freight" });
  });

  test("a 0% code gets its GSTR-1 category and keeps it", async ({ page }) => {
    const [profile] = await db((sql) => sql<{ config: Json }[]>`select config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default`);
    const write = (config: Json) => db((sql) => sql`update public.tax_profiles set config = ${sql.json(config as never)} where tenant_id = ${TENANT_ONE} and is_default`);
    const base: Json = { ...profile!.config, default_rate: "18", rates: { GST5: "5", MILK: "0", PETROL: "0" } };
    delete base.rate_categories;
    await write(base);
    try {
      await signIn(page, "admin", "/settings/tax");
      const row = async (code: string) => {
        const codes = await page.getByLabel(/^Code, row \d+$/).evaluateAll((all) => all.map((i) => (i as HTMLInputElement).value));
        return codes.indexOf(code) + 1;
      };
      const category = async (code: string) => page.getByLabel(`GSTR-1 category, row ${await row(code)}`, { exact: true });
      await expect(page.getByLabel(/^GSTR-1 category, row/)).toHaveCount(2);
      await expect(await category("MILK")).toHaveValue("");
      await (await category("MILK")).selectOption("exempt");
      await (await category("PETROL")).selectOption("non_gst");
      await page.getByRole("button", { name: "Add code" }).click();
      await page.getByLabel("Code, row 4").fill("SALT");
      await page.getByLabel("Rate in percent, row 4").fill("0.00");
      await page.getByLabel("GSTR-1 category, row 4").selectOption("nil_rated");
      await screenCheck(page);
      await page.getByRole("button", { name: "Save tax rates" }).click();
      await expect(page.getByText("Tax rates saved. New sales use them from now on.")).toBeVisible({ timeout: 30_000 });
      await page.reload();
      await expect(await category("MILK")).toHaveValue("exempt");
      await expect(await category("PETROL")).toHaveValue("non_gst");
      await expect(await category("SALT")).toHaveValue("nil_rated");
      // Removed and typed again before saving: the saved category is what the server keeps, so that is what shows.
      await page.getByRole("button", { name: "Remove" }).nth((await row("MILK")) - 1).click();
      await page.getByRole("button", { name: "Add code" }).click();
      await page.getByLabel("Code, row 4").fill("MILK");
      await page.getByLabel("Rate in percent, row 4").fill("0");
      await expect(page.getByLabel("GSTR-1 category, row 4")).toHaveValue("exempt");
      // Not 0% any more: no category to choose or send.
      await page.getByLabel(`Rate in percent, row ${await row("MILK")}`).fill("5");
      await expect(page.getByLabel(/^GSTR-1 category, row/)).toHaveCount(2);
      await page.getByRole("button", { name: "Save tax rates" }).click();
      await expect(page.getByText("Tax rates saved. New sales use them from now on.").first()).toBeVisible({ timeout: 30_000 });
      await expect
        .poll(async () => (await db((sql) => sql<{ c: Json }[]>`select config->'rate_categories' as c from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default`))[0]!.c)
        .toEqual({ PETROL: "non_gst", SALT: "nil_rated" });
    } finally {
      await write(profile!.config);
    }
  });

  test.describe("1 April", () => {
    let series: { id: string; prefix: string; fiscal_year_label: string | null; created_at: Date }[] = [];
    test.beforeEach(() =>
      db(async (sql) => {
        series = await sql`select id, prefix, fiscal_year_label, created_at from public.invoice_number_series where tenant_id = ${TENANT_ONE}`;
        await sql`insert into public.invoice_number_series (tenant_id, series_key, prefix, next_number) values (${TENANT_ONE}, 'tax_invoice', 'INV-', 1) on conflict (tenant_id, series_key) do nothing`;
        await sql`update public.invoice_number_series set created_at = now() - interval '1 year', fiscal_year_label = null where tenant_id = ${TENANT_ONE}`;
      })
    );
    test.afterEach(() =>
      db(async (sql) => {
        await sql`delete from public.invoice_number_series where tenant_id = ${TENANT_ONE} and not (id = any(${series.map((s) => s.id)}::uuid[]))`;
        for (const s of series) {
          await sql`update public.invoice_number_series set prefix = ${s.prefix}, fiscal_year_label = ${s.fiscal_year_label}, created_at = ${s.created_at},
            pending_prefix = null, pending_prefix_from = null, fy_confirmed_at = null, fy_confirmed_by = null where id = ${s.id}`;
        }
      })
    );

    test("the reminder opens a dialog, a confirmation changes the series and clears it", async ({ page }) => {
      await signIn(page, "ops", "/dashboard");
      const banner = page.getByText(/^Confirm your invoice number prefixes for FY \d{4}-\d{2}\.$/);
      await expect(banner).toBeVisible();
      await screenCheck(page);
      await page.getByRole("button", { name: "Review & confirm prefixes" }).click();
      const dialog = page.getByRole("dialog", { name: "Confirm Financial Year Prefixes" });
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Review & confirm prefixes" })).toBeFocused();
      await page.keyboard.press("Enter");
      const input = dialog.getByLabel("Tax invoices");
      await expect(input).toHaveValue(/\d{2}-?\d{2}/);
      await expect(dialog.getByText(/From 15 March|from 15 March/)).toBeVisible();
      await screenCheck(page);
      await input.fill("INV 1");
      await dialog.getByRole("button", { name: "Confirm prefixes" }).click();
      await expect(dialog.getByText("Use 1 to 16 letters, numbers, slashes, dashes or underscores.")).toBeVisible();
      await dialog.getByRole("button", { name: "Close" }).click();
      await expect(dialog).toHaveCount(0);

      await page.goto("/settings");
      await expect(page.getByRole("heading", { name: "Document number series" })).toBeVisible();
      await page.getByRole("button", { name: "Confirm FY Prefixes" }).click();
      const prefix = `E${tag.slice(-3)}/`;
      await input.fill(prefix);
      await dialog.getByRole("button", { name: "Confirm prefixes" }).click();
      await expect(page.getByText(/^Prefixes confirmed for FY/)).toBeVisible({ timeout: 30_000 });
      await expect(dialog).toHaveCount(0);
      await expect(banner).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Confirm FY Prefixes" })).toHaveCount(0);
      await expect(page.getByText(/^All prefixes in use are confirmed for FY/)).toBeVisible();
      await screenCheck(page);
      const [row] = await db((sql) => sql<{ p: string; fy: string | null }[]>`
        select coalesce(pending_prefix, prefix) as p, fiscal_year_label as fy from public.invoice_number_series where tenant_id = ${TENANT_ONE} and series_key = 'tax_invoice'`);
      expect(row).toEqual({ p: prefix, fy: expect.stringMatching(/^FY \d{4}-\d{2}$/) });
      await page.reload();
      await expect(page.getByRole("heading", { name: "Document number series" })).toBeVisible();
      await expect(banner).toHaveCount(0);
    });

    test("only admins and operations see it", async ({ page }) => {
      for (const user of ["warehouse", "viewer"] as const) {
        await page.context().clearCookies();
        await signIn(page, user, "/orders");
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await expect(page.getByRole("button", { name: "Review & confirm prefixes" })).toHaveCount(0);
      }
    });

    test("a workspace outside India sees nothing of it", async ({ page }) => {
      await db((sql) => sql`update public.tenants set country_code = 'AE' where id = ${TENANT_ONE}`);
      try {
        // Not the words alone: the history of a document keeps what was logged while the workspace was Indian.
        const noEway = page.getByRole("region", { name: /^E-way bill/ }).or(page.getByRole("button", { name: /e-way bill|transport details/i }));
        await signIn(page, "admin", `/invoices?invoiceId=${big.invoiceId}`);
        await expect(page.getByRole("dialog").getByText(`E2G/${tag}/1`).first()).toBeVisible();
        await expect(noEway).toHaveCount(0);
        await page.goto("/invoices");
        await page.getByRole("button", { name: "Export", exact: true }).click();
        await expect(page.getByLabel("Section", { exact: true }).locator("option")).toHaveText(["Sales register"]);
        await expect(page.getByText(/GSTR-1/)).toHaveCount(0);
        await page.goto(`/orders?orderId=${big.orderId}`);
        await expect(page.getByRole("dialog").getByText(`SO-E2G/${tag}/1`)).toBeVisible();
        await expect(noEway).toHaveCount(0);
        await page.goto("/settings");
        await expect(page.getByText("Warehouses & stores")).toBeVisible();
        await expect(page.getByText(/Review & confirm prefixes|Confirm FY Prefixes|Document number series/)).toHaveCount(0);
        await screenCheck(page);
      } finally {
        await db((sql) => sql`update public.tenants set country_code = 'IN' where id = ${TENANT_ONE}`);
      }
    });
  });
});
