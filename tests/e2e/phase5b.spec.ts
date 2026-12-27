import type { Browser, Page } from "@playwright/test";
import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

/**
 * Phase 5B: CRM directory + Customer 360, deals board/table, price lists, quote builder with margin
 * approval, public buyer portal, conversion and RBAC. Runs against `next start` (1440 and 390).
 */

test.describe.configure({ timeout: 240_000 });

const RUN = Date.now().toString(36).toUpperCase();
const COST = "211.83";
/** Internal figures and labels that must never reach a buyer's browser. */
const INTERNAL = /211\.83|cost_price|costPrice|margin_pct|marginPct|net margin|\bcost price\b|INTERNAL-ONLY/i;

async function openPublic(browser: Browser, page: Page, path: string) {
  // A buyer has no session and no staff cookies.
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

test.describe("unauthenticated", () => {
  test("CRM and quotation routes redirect; public quote route stays open with private headers", async ({ page }) => {
    for (const path of ["/crm", "/crm/deals", "/crm/price-lists", "/quotations"]) {
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect(response.status(), path).toBe(307);
      expect(response.headers().location).toContain("/sign-in?next=");
    }
    const token = "A".repeat(43);
    for (const path of [`/quote/founder/${token}`, `/quote/founder/${token}/pdf`]) {
      const response = await page.request.get(path, { maxRedirects: 0 });
      expect([200, 404], path).toContain(response.status());
      const headers = response.headers();
      expect(headers["referrer-policy"], path).toBe("no-referrer");
      expect(headers["x-robots-tag"], path).toBe("noindex, nofollow");
      expect(headers["cache-control"], path).toContain("no-store");
    }
    await page.goto(`/quote/founder/${token}`);
    await expect(page.getByText("This quotation link is not available.")).toBeVisible();
    await screenCheck(page);
  });
});

test.describe("quote flow (tenant admin)", () => {
  test.describe.configure({ mode: "serial" });

  let tag = "";
  let sku = "";
  let lead = "";
  let list = "";
  let quoteUrl = "";
  let quoteLink = "";

  test.beforeAll(async ({}, info) => {
    tag = `${info.project.name.startsWith("mobile") ? "M" : "D"}${RUN}`;
    sku = `E2EQ-${tag}`;
    lead = `E2E Lead ${tag}`;
    list = `E2E List ${tag}`;
  });

  test("seed a stocked product with a cost price", async ({ page }) => {
    await signIn(page, "admin", "/catalog?new=1");
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Master SKU").fill(sku);
    await drawer.getByLabel("Product name").fill("E2E Quoted Widget");
    await drawer.getByLabel("Selling price").fill("399");
    await drawer.getByLabel("Purchase price", { exact: true }).fill(COST);
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await expect(drawer.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });

    await page.goto(`/catalog?q=${sku}`);
    await page.getByRole("button", { name: sku, exact: true }).click();
    const product = page.getByRole("dialog").first();
    await product.getByRole("tab", { name: "Inventory" }).click();
    await product.getByRole("button", { name: /^Adjust / }).first().click();
    const sheet = page.getByRole("dialog").last();
    await sheet.getByLabel("Movement").selectOption("receipt");
    await sheet.getByLabel("Quantity change").fill("25");
    await sheet.getByRole("button", { name: "Apply" }).click();
    await expect(sheet.getByRole("button", { name: "Apply" })).toBeHidden({ timeout: 30_000 });
  });

  test("price list with a quantity break", async ({ page }) => {
    await signIn(page, "admin", "/crm/price-lists");
    await page.getByRole("button", { name: "New price list" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("List name").fill(list);
    await drawer.getByLabel("Currency", { exact: true }).fill("INR");
    await drawer.getByLabel("Add quantity break").fill(sku);
    await drawer.getByLabel("Add quantity break").press("Enter");
    await drawer.getByLabel("Min quantity").fill("10");
    await drawer.getByLabel("Unit price").fill("350");
    await screenCheck(page);
    await drawer.getByRole("button", { name: "Save price list" }).click();
    await expect(page.getByRole("button", { name: list }).or(page.getByRole("dialog").getByText(list)).first()).toBeVisible({ timeout: 30_000 });
  });

  test("CRM directory: lead, Customer 360 contact and activity", async ({ page }) => {
    await signIn(page, "admin", "/crm");
    await screenCheck(page);
    await page.getByRole("button", { name: "New lead" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Lead name").fill(lead);
    await drawer.getByLabel("Company").fill(`Co ${tag}`);
    await drawer.getByLabel("Price list").selectOption({ label: `${list} (INR)` });
    await drawer.getByRole("button", { name: "Save changes" }).click();
    await page.waitForURL(/[?&]lead=/, { timeout: 60_000 });

    const profile = page.getByRole("dialog");
    await expect(profile.getByRole("button", { name: "Add contact" })).toBeVisible({ timeout: 30_000 });
    await profile.getByLabel("Contact name").fill("Asha Buyer");
    await profile.getByRole("button", { name: "Add contact" }).click();
    await expect(profile.getByText("Asha Buyer")).toBeVisible({ timeout: 30_000 });
    // The form resets after the save instead of throwing.
    await expect(profile.getByLabel("Contact name")).toHaveValue("");

    await profile.getByLabel("Subject").fill("Intro call");
    await profile.getByRole("button", { name: "Log activity" }).click();
    await expect(profile.getByText("Intro call")).toBeVisible({ timeout: 30_000 });
    await expect(profile.getByLabel("Subject")).toHaveValue("");
    await screenCheck(page);
  });

  test("deals: board and table views", async ({ page }) => {
    await signIn(page, "admin", "/crm/deals");
    await screenCheck(page);
    await page.getByRole("button", { name: "New deal" }).click();
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Deal name").fill(`E2E Deal ${tag}`);
    await drawer.getByLabel("Expected value").fill("3500");
    await drawer.getByLabel("Lead", { exact: true }).selectOption({ label: lead });
    await drawer.getByRole("button", { name: "Save deal" }).click();
    await page.waitForURL(/[?&]deal=/, { timeout: 60_000 });
    await page.goto("/crm/deals");
    await expect(page.getByRole("button", { name: `E2E Deal ${tag}` })).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);
    await page.getByRole("button", { name: "Table", exact: true }).click();
    await page.waitForURL(/view=table/);
    await expect(page.locator("tbody").getByText(`E2E Deal ${tag}`)).toBeVisible();
    await screenCheck(page);
    await page.getByRole("button", { name: "Board", exact: true }).click();
    await expect(page.getByRole("region", { name: "New lead" })).toBeVisible();
  });

  test("quote builder: stock badge, quantity break, override, currency clearing, margin approval, PDF, send", async ({ page }) => {
    await signIn(page, "admin", "/quotations?new=1");
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Lead", { exact: true }).selectOption({ label: lead });
    await drawer.getByLabel("Add product").fill(sku);
    await drawer.getByLabel("Add product").press("Enter");
    await expect(drawer.getByText(/Available\s*25/)).toBeVisible({ timeout: 30_000 });
    await drawer.getByLabel("Qty", { exact: true }).fill("10");
    // The list's break for 10 units applies without typing a price.
    await expect(drawer.getByText(/Resolved: .*350/)).toBeVisible({ timeout: 30_000 });

    const price = drawer.getByLabel("Buyer unit price");
    await price.fill("999");
    await drawer.getByLabel("Currency", { exact: true }).fill("USD");
    await expect(price).toHaveValue("");
    await drawer.getByLabel("Currency", { exact: true }).fill("");
    await expect(price).toHaveValue("");

    await price.fill("220");
    await expect(drawer.getByText(/is below the .* floor/)).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);
    await drawer.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL(/quotationId=/, { timeout: 60_000 });
    quoteUrl = new URL(page.url()).pathname + new URL(page.url()).search;

    await drawer.getByRole("button", { name: "Submit for approval" }).click();
    await drawer.getByRole("button", { name: "Approve margin" }).click({ timeout: 60_000 });
    const send = drawer.getByRole("button", { name: "Send and copy link" });
    await expect(send).toBeVisible({ timeout: 60_000 });

    const href = await drawer.getByRole("link", { name: "Download A4 PDF" }).getAttribute("href");
    const pdf = await page.request.get(href!);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()["content-type"]).toBe("application/pdf");
    expect((await pdf.body()).toString("latin1")).not.toMatch(INTERNAL);

    await send.click();
    const link = drawer.getByText(/^\/quote\//);
    await expect(link).toBeVisible({ timeout: 60_000 });
    quoteLink = (await link.textContent())!.trim();
    await screenCheck(page);
  });

  test("public portal: no internal figures, request changes, revise, accept, expired", async ({ page, browser }) => {
    await signIn(page, "admin", quoteUrl);
    const first = await openPublic(browser, page, quoteLink);
    const response = first.response;
    let { buyer, context, problems } = first;
    expect(response.headers()["referrer-policy"]).toBe("no-referrer");
    expect(await response.text()).not.toMatch(INTERNAL);
    await expect(buyer.getByRole("button", { name: "Accept quote" })).toBeVisible();
    expect(await buyer.content()).not.toMatch(INTERNAL);
    await screenCheck(buyer);
    const pdf = await buyer.request.get(`${quoteLink}/pdf`);
    expect(pdf.status()).toBe(200);
    expect((await pdf.body()).toString("latin1")).not.toMatch(INTERNAL);

    await buyer.getByRole("button", { name: "Request changes" }).click();
    await buyer.getByLabel("Your name").fill("Asha Buyer");
    await buyer.getByLabel("What should change").fill("Please round it down");
    await buyer.getByRole("button", { name: "Send request" }).click();
    await expect(buyer.getByText("You asked for changes. The seller has your note.")).toBeVisible({ timeout: 30_000 });
    expect(problems).toEqual([]);
    await context.close();

    // Revision kills the old link.
    await page.reload();
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("What changed").fill("Rounded");
    await drawer.getByRole("button", { name: "Save as new revision" }).click();
    await expect(drawer.getByRole("button", { name: "Submit for approval" })).toBeVisible({ timeout: 60_000 });
    await drawer.getByRole("button", { name: "Submit for approval" }).click();
    await drawer.getByRole("button", { name: "Approve margin" }).click({ timeout: 60_000 });
    await drawer.getByRole("button", { name: "Send and copy link" }).click({ timeout: 60_000 });
    const link = drawer.getByText(/^\/quote\//);
    await expect(link).toBeVisible({ timeout: 60_000 });
    const second = (await link.textContent())!.trim();
    expect(second).not.toBe(quoteLink);

    ({ buyer, context, problems } = await openPublic(browser, page, quoteLink));
    await expect(buyer.getByText("This quotation link is not available.")).toBeVisible();
    await buyer.goto(second);
    await buyer.getByLabel("Your name").fill("Asha Buyer");
    await buyer.getByRole("button", { name: "Confirm acceptance" }).click();
    await expect(buyer.getByText(/You accepted this quotation\./)).toBeVisible({ timeout: 30_000 });
    expect(await buyer.content()).not.toMatch(INTERNAL);
    await screenCheck(buyer);
    expect(problems).toEqual([]);
    await context.close();
    quoteLink = second;
  });

  test("one-click conversion to a tax invoice", async ({ page }) => {
    await signIn(page, "admin", quoteUrl);
    const drawer = page.getByRole("dialog");
    await drawer.getByRole("button", { name: "Convert", exact: true }).click();
    const confirm = page.getByRole("dialog").last();
    await confirm.getByLabel("Create").selectOption("tax_invoice");
    await confirm.getByRole("button", { name: "Convert now" }).click();
    await expect(page.getByRole("link", { name: "Open order" })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("button", { name: "Convert", exact: true })).toHaveCount(0);
    await screenCheck(page);
  });

  test("expired link shows the expired state and no prices", async ({ page, browser }) => {
    await signIn(page, "admin", "/quotations?new=1");
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Buyer name").fill(`Expiring ${tag}`);
    await drawer.getByLabel("Add product").fill(sku);
    await drawer.getByLabel("Add product").press("Enter");
    await expect(drawer.getByText(/Resolved: /)).toBeVisible({ timeout: 30_000 });
    await drawer.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL(/quotationId=/, { timeout: 60_000 });
    await drawer.getByRole("button", { name: "Send and copy link" }).click({ timeout: 60_000 });
    const link = drawer.getByText(/^\/quote\//);
    await expect(link).toBeVisible({ timeout: 60_000 });
    const path = (await link.textContent())!.trim();
    await expireQuote(new URL(page.url()).searchParams.get("quotationId")!);

    const { buyer, context, problems } = await openPublic(browser, page, path);
    await expect(buyer.getByRole("heading", { name: "This quotation has expired" })).toBeVisible();
    await expect(buyer.getByRole("button", { name: "Accept quote" })).toHaveCount(0);
    expect(await buyer.content()).not.toMatch(INTERNAL);
    await screenCheck(buyer);
    expect((await buyer.request.get(`${path}/pdf`)).status()).toBe(410);
    expect(problems).toEqual([]);
    await context.close();
  });

  test("sales rep sees no cost or approval controls; viewer is read-only", async ({ page }) => {
    await signIn(page, "sales", "/quotations?new=1");
    await page.getByRole("dialog").getByLabel("Buyer name").fill(`Rep buyer ${tag}`);
    const drawer = page.getByRole("dialog");
    await drawer.getByLabel("Add product").fill(sku);
    await drawer.getByLabel("Add product").press("Enter");
    await drawer.getByLabel("Buyer unit price").fill("220");
    await expect(drawer.getByText(/Resolved: /)).toBeVisible({ timeout: 30_000 });
    expect(await drawer.innerText()).not.toMatch(INTERNAL);
    await drawer.getByRole("button", { name: "Save draft" }).click();
    await page.waitForURL(/quotationId=/, { timeout: 60_000 });
    await expect(drawer.getByRole("button", { name: "Submit for approval" })).toBeVisible({ timeout: 60_000 });
    await drawer.getByRole("button", { name: "Submit for approval" }).click();
    await expect(drawer.getByText("Pending manager approval").first()).toBeVisible({ timeout: 60_000 });
    await expect(drawer.getByRole("button", { name: "Approve margin" })).toHaveCount(0);
    expect(await page.content()).not.toContain(COST);
    await screenCheck(page);

    await page.context().clearCookies();
    await signIn(page, "viewer", quoteUrl);
    await expect(page.getByRole("dialog").getByText("You can view this quotation.")).toBeVisible();
    await expect(page.getByRole("dialog").getByRole("button", { name: /Save|Send|Convert/ })).toHaveCount(0);
    expect(await page.content()).not.toContain(COST);
    await screenCheck(page);
    await page.goto("/quotations");
    await expect(page.getByRole("button", { name: "New quotation" })).toHaveCount(0);
  });
});

/** Back-dates the expiry. Local stack only. */
async function expireQuote(id: string): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    throw new Error("Run through `node scripts/local-env.mjs` against the local stack.");
  }
  const db = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await db`update public.quotations set expires_at = now() - interval '1 minute' where id = ${id}`;
  } finally {
    await db.end();
  }
}
