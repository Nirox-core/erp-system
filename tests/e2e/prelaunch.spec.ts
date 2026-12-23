import { randomUUID } from "node:crypto";

import postgres from "postgres";

import { expect, screenCheck, signIn, test } from "./fixtures";

/** Pre-launch hardening A: /admin workspace mode, India-only GSTR-1 and the stale-workspace guard. */
const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const HEADER = "x-oms-expected-tenant";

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

test.describe("workspace mode", () => {
  const setMode = (on: boolean) => db((sql) => sql`update public.tenants set sandbox_mode = ${on} where id = ${TENANT_ONE}`);
  test.beforeAll(() => setMode(false));
  test.afterAll(() => setMode(false));

  test("platform staff switch Tenant #1 to Sandbox and back, with a reason", async ({ page }) => {
    await signIn(page, "admin", `/admin/tenants?tenantId=${TENANT_ONE}`);
    const form = page.getByRole("dialog").locator("form").filter({ has: page.getByRole("heading", { name: "Workspace mode" }) });
    const submit = async (button: string) => {
      await form.getByLabel("Reason for the mode change (required, audited)").fill("e2e: sandbox drill");
      await form.getByRole("button", { name: button }).click();
    };
    await expect(form.getByText("Live", { exact: true })).toBeVisible();
    await submit("Switch to Sandbox");
    await expect(form.getByText("Sandbox", { exact: true })).toBeVisible({ timeout: 30_000 });
    await screenCheck(page);
    await submit("Switch to Live");
    await expect(form.getByText("Live", { exact: true })).toBeVisible({ timeout: 30_000 });
    const rows = await db((sql) => sql<{ n: number }[]>`
      select count(*)::int as n from public.audit_logs
      where action = 'admin.sandbox_mode_set' and tenant_id = ${TENANT_ONE} and metadata->>'reason' = 'e2e: sandbox drill'`);
    expect(rows[0]!.n).toBeGreaterThanOrEqual(2);
  });
});

test.describe("workspace outside India", () => {
  const setCountry = (code: string) => db((sql) => sql`update public.tenants set country_code = ${code} where id = ${TENANT_ONE}`);
  test.beforeAll(() => setCountry("AE"));
  test.afterAll(() => setCountry("IN"));

  test("sees no GSTR-1 export and cannot request one", async ({ page }) => {
    await signIn(page, "admin", "/invoices");
    await page.getByRole("button", { name: "Export", exact: true }).click();
    await expect(page.getByLabel("Section", { exact: true }).locator("option")).toHaveText(["Sales register"]);
    await screenCheck(page);
    const day = new Date().toISOString().slice(0, 10);
    expect((await page.request.get(`/invoices/export?kind=gstr1_cdnr&from=${day}&to=${day}`)).status()).toBe(403);
    expect((await page.request.get(`/invoices/export?kind=register&from=${day}&to=${day}`)).status()).toBe(200);
  });
});

test("writes name the workspace on screen; a tab left in another workspace saves nothing and says why", async ({ page }) => {
  await signIn(page, "admin", "/catalog?new=1");
  const drawer = page.getByRole("dialog");
  const sku = `E2EPL-${Date.now().toString(36).toUpperCase()}`;
  await drawer.getByLabel("Master SKU").fill(sku);
  await drawer.getByLabel("Product name").fill("Stale tab widget");
  await drawer.getByLabel("Selling price").fill("100");

  // What the server would see if this tab had been rendered for a workspace that is no longer the active one.
  const sent: (string | undefined)[] = [];
  await page.route("**/catalog**", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    sent.push(request.headers()[HEADER]);
    await route.continue({ headers: { ...request.headers(), [HEADER]: randomUUID() } });
  });
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(drawer.getByText("Your active workspace changed after this page was opened").first()).toBeVisible({ timeout: 30_000 });
  expect(new Set(sent)).toEqual(new Set([TENANT_ONE]));
  expect((await db((sql) => sql`select 1 from public.products where sku = ${sku}`)).length).toBe(0);
  await screenCheck(page);

  await page.unroute("**/catalog**");
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await expect(drawer.getByText("Changes saved.")).toBeVisible({ timeout: 30_000 });
});
