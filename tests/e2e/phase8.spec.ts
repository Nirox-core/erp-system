import { randomUUID } from "node:crypto";

import type { Page } from "@playwright/test";
import postgres from "postgres";

import { seededInt } from "../../lib/reconciliation/seeded";

import { credentials, expect as baseExpect, screenCheck, setUpTwoStep, signIn, test } from "./fixtures";

/**
 * Phase 8: supplier -> foreign-currency purchase order -> cost-blind receiving -> WAC and payments,
 * reconciliation (valuation, settlements, freight, risk), /admin and audited impersonation.
 * Runs against `next start` on desktop (1440) and mobile (390). Run with `--trace off` on the dev laptop.
 */
test.describe.configure({ mode: "serial", timeout: Number(process.env.E2E_TIMEOUT ?? 600_000) });
test.use({
  actionTimeout: 60_000,
  navigationTimeout: 90_000,
  screenshot: "only-on-failure",
  launchOptions: { args: ["--disable-gpu", "--disable-extensions", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=384"] },
});
const expect = baseExpect.configure({ timeout: 45_000 });

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const SANDBOX = "b0000000-0000-4000-8000-000000000002";

/** 10 x 737.37 + 53.53 shipping at 83.19: landed unit cost 61787.1264 INR. None may reach warehouse staff. */
const PRICE = "737.37";
const SHIPPING = "53.53";
const RATE = "83.19";
const MONEY = /737\.37|53\.53|83\.19|7,373\.70|7373\.7|7,427\.23|7427\.23|61787|61,787|US\$|\$\s?7/;
const DATA_KEYS = /(unitPrice|lineTotal|balanceDue|landedUnitCostBase|costPrice|unitCost|wacValue)\\*":\\*"?\d|(baseCurrency|currency)\\*":\\*"[A-Z]{3}/;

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

async function switchUser(page: Page, key: Parameters<typeof signIn>[1], next?: string) {
  // Leave the page first, so its live stream and polls cannot fire once the cookies are gone.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, key, next);
}

const dialog = (page: Page) => page.getByRole("dialog").last();

let tag = "";
let sku = "";
let combo = "";
let supplier = "";
let poId = "";
let poNumber = "";

test.beforeAll(async ({}, info) => {
  tag = `${Date.now().toString(36).toUpperCase()}${info.project.name.startsWith("mobile") ? "M" : "D"}`;
  sku = `P8E-${tag}`;
  combo = `P8E-SET-${tag}`;
  supplier = `E2E Supplier ${tag}`;
  await db(async (sql) => {
    await sql`update public.tenants set sandbox_mode = true where id = ${TENANT_ONE}`;
    await sql`update public.tenants set suspended_at = null where id = ${SANDBOX}`;
    await sql`update public.impersonation_sessions set ended_at = now(), end_reason = 'stopped' where ended_at is null`;
    await sql.begin(async (tx) => {
      const [part] = await tx<{ id: string }[]>`
        insert into public.products (tenant_id, sku, name, selling_price) values (${TENANT_ONE}, ${sku}, ${`Phase 8 part ${tag}`}, 999) returning id`;
      const [set] = await tx<{ id: string }[]>`
        insert into public.products (tenant_id, sku, name, selling_price, is_bundle, track_inventory)
        values (${TENANT_ONE}, ${combo}, ${`Phase 8 combo ${tag}`}, 1999, true, false) returning id`;
      await tx`insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) values (${TENANT_ONE}, ${set!.id}, ${part!.id}, 2)`;
    });
    // newbie = a tenant_admin who is not platform staff, in the sandbox workspace.
    await sql`
      insert into public.tenant_memberships (tenant_id, user_id, role)
      select ${SANDBOX}, u.id, 'tenant_admin' from public.users u where u.email = 'newbie@example.test'
      on conflict (tenant_id, user_id) do update set role = excluded.role`;
  });
});

test.afterAll(async () => {
  await db(async (sql) => {
    await sql`update public.tenants set sandbox_mode = false where id = ${TENANT_ONE}`;
    await sql`update public.tenants set suspended_at = null where id = ${SANDBOX}`;
    // Fixture teardown only: newbie can be the sandbox's sole admin, which the last-admin trigger protects.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from public.tenant_memberships m using public.users u where u.id = m.user_id and u.email = 'newbie@example.test' and m.tenant_id = ${SANDBOX}`;
    });
    // Other specs sign this person in with the password alone.
    await sql`delete from auth.mfa_factors f using auth.users u where u.id = f.user_id and u.email = 'newbie@example.test'`;
  });
});

test("supplier and foreign-currency purchase order; combo SKUs cannot be ordered", async ({ page }) => {
  await signIn(page, "admin", "/procurement/suppliers");
  await page.getByRole("button", { name: "Add supplier" }).click();
  await dialog(page).getByLabel("Supplier name").fill(supplier);
  await dialog(page).getByLabel("Currency").fill("USD");
  await dialog(page).getByRole("button", { name: "Save" }).click();
  await expect.poll(() => db(async (sql) => (await sql`select 1 from public.suppliers where name = ${supplier}`).length)).toBe(1);
  await page.goto("/procurement/suppliers");
  await expect(page.getByRole("button", { name: supplier })).toBeVisible();
  await screenCheck(page);

  await page.goto("/procurement");
  await page.getByRole("button", { name: "New purchase order" }).click();
  const drawer = dialog(page);
  await drawer.getByLabel("Supplier").selectOption({ label: supplier });
  await drawer.getByLabel("Currency").fill("USD");
  await drawer.getByLabel("Exchange rate (1 USD in INR)").fill(RATE);
  await drawer.getByLabel("Shipping").fill(SHIPPING);
  await drawer.getByLabel("Search SKU").fill(combo);
  await expect(drawer.getByText("No matching SKUs")).toBeVisible();
  await drawer.getByLabel("Search SKU").fill(sku);
  await drawer.getByRole("option").filter({ hasText: sku }).getByRole("button").click();
  await expect(drawer.getByText(`Phase 8 part ${tag}`)).toBeVisible();
  await drawer.getByLabel("Quantity").fill("10");
  await drawer.getByLabel("Unit price").fill(PRICE);
  // Starts with the item's own rate; this supplier charges no tax.
  await expect(drawer.getByLabel("Tax %")).not.toHaveValue("0");
  await drawer.getByLabel("Tax %").fill("0");
  await screenCheck(page);
  await drawer.getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(/poId=/);
  poId = new URL(page.url()).searchParams.get("poId")!;
  await dialog(page).getByRole("button", { name: "Send to supplier" }).click();
  await expect(dialog(page).getByRole("button", { name: "Receive goods" })).toBeVisible();
  // Positive control: a manager does see the money.
  await expect(dialog(page)).toContainText("7,427.23");
  await expect(dialog(page)).toContainText("7,373.70");
  poNumber = await db(async (sql) => (await sql<{ n: string }[]>`select po_number as n from public.purchase_orders where id = ${poId}`)[0]!.n);
});

test("warehouse staff receive without any price, cost, total or currency in the page", async ({ page, consoleGuard }) => {
  consoleGuard.allow(/403/);
  await signIn(page, "warehouse", "/procurement");
  await expect(page.getByRole("heading", { name: "Receiving desk" })).toBeVisible();
  await page.getByRole("button", { name: poNumber }).click();
  const drawer = dialog(page);
  await drawer.getByLabel("Quantity to receive").fill("4");
  await drawer.getByRole("button", { name: "Confirm receipt" }).click();
  await expect(drawer.getByText(`Receipt ${poNumber}/R1 posted.`)).toBeVisible();
  await expect(drawer.getByText("Remaining: 6 (4 / 10)")).toBeVisible();
  await drawer.getByLabel("Quantity to receive").fill("6");
  await drawer.getByRole("button", { name: "Confirm receipt" }).click();
  await expect(drawer.getByText(`Receipt ${poNumber}/R2 posted.`)).toBeVisible();

  for (const path of ["/procurement", `/procurement?poId=${poId}`]) {
    const response = await page.goto(path);
    expect(response!.status()).toBe(200);
    await screenCheck(page);
    for (const source of [await response!.text(), await page.content()]) {
      expect(source).not.toMatch(MONEY);
      expect(source).not.toMatch(DATA_KEYS);
    }
  }
  for (const path of ["/procurement/suppliers", "/reconciliation", "/reconciliation/settlements", "/reconciliation/freight", "/reconciliation/risk", "/admin", "/admin/audit-logs"]) {
    expect((await page.goto(path))!.status(), path).toBe(403);
  }
  await page.goto("/help");
  await expect(page.getByRole("heading", { name: "Procurement & reconciliation" })).toBeVisible();
  await screenCheck(page);
});

test("manager sees stock and average cost, records and voids a payment", async ({ page }) => {
  await signIn(page, "admin", `/procurement?poId=${poId}`);
  const [row] = await db((sql) => sql<{ cost: string; qty: string }[]>`
    select p.cost_price::text as cost, sum(b.available)::text as qty from public.products p
    join public.stock_balances b on b.product_id = p.id where p.sku = ${sku} and p.tenant_id = ${TENANT_ONE} group by p.cost_price`);
  expect(row).toEqual({ cost: "61787.1264", qty: "10.0000" });
  const drawer = dialog(page);
  await expect(drawer.getByText("Completed", { exact: true })).toBeVisible();
  await drawer.getByLabel("Amount (USD)").fill("100");
  await drawer.getByRole("button", { name: "Record payment" }).click();
  await expect(page.locator("[data-toast-item='success']").filter({ hasText: "Payment recorded." })).toBeVisible();
  page.once("dialog", (d) => void d.accept("paid from the wrong bank"));
  await drawer.getByRole("button", { name: "Void" }).click();
  await expect(drawer.getByText("(voided)")).toBeVisible();
  await screenCheck(page);
  await page.goto(`/inventory?q=${sku}`);
  await expect(page.getByText(sku).first()).toBeVisible();
});

test("reconciliation: valuation and aging, sandbox settlement and export, carrier bill dispute, risk scan", async ({ page }) => {
  const awb = `AWB${tag}`;
  // The sandbox carrier is deterministic per shipment id: pick one it re-weighs, so there is a variance to dispute.
  let shipmentId = randomUUID();
  while (seededInt(shipmentId, 100) >= 30) shipmentId = randomUUID();
  await db(async (sql) => {
    await sql`
      insert into public.shipments (id, tenant_id, awb, provider, status, route, sandbox, currency)
      values (${shipmentId}, ${TENANT_ONE}, ${awb}, 'sandbox', 'delivered', 'marketplace', true, 'INR')`;
    await sql`
      insert into public.freight_reconciliation (tenant_id, shipment_id, expected_amount, currency, quoted_weight_kg, cod_expected_amount, cod_remittance_status, status)
      values (${TENANT_ONE}, ${shipmentId}, 80, 'INR', 1, 500, 'pending', 'quoted')`;
  });
  await signIn(page, "admin", "/reconciliation");
  const fifo = page.getByRole("button", { name: "FIFO" });
  await fifo.click();
  await expect(fifo).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("valuation-total")).toContainText("₹");
  await page.getByRole("button", { name: "Weighted average" }).click();
  await expect(fifo).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("heading", { name: "Supplier payables" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Not due" }).first()).toBeVisible();
  await screenCheck(page);

  await page.goto("/reconciliation/settlements");
  await page.getByRole("button", { name: "Import settlement" }).click();
  await dialog(page).getByLabel("Import settlement").selectOption("sandbox");
  await dialog(page).getByLabel("Channel").selectOption("amazon");
  const ref = `SBX-${tag}`;
  await dialog(page).getByLabel("Settlement ref").fill(ref);
  await dialog(page).getByRole("button", { name: "Generate sandbox" }).click();
  await page.getByRole("button", { name: ref }).click();
  await expect(dialog(page).getByRole("heading", { name: ref })).toBeVisible();
  await screenCheck(page);
  const href = await dialog(page).getByRole("link", { name: "Export lines CSV" }).getAttribute("href");
  const file = await page.request.get(href!);
  expect(file.status()).toBe(200);
  expect(file.headers()["content-type"]).toContain("text/csv");

  await page.goto("/reconciliation/freight");
  await page.getByRole("button", { name: "Import bills" }).click();
  await dialog(page).getByLabel("Import bills").selectOption("sandbox");
  await dialog(page).getByRole("button", { name: "Simulate sandbox bills" }).click();
  await expect.poll(() => db(async (sql) => (await sql`
    select 1 from public.freight_reconciliation f join public.shipments s on s.id = f.shipment_id where s.awb = ${awb} and f.billed_amount is not null`).length)).toBe(1);
  await page.goto(`/reconciliation/freight?q=${awb}`);
  await page.getByRole("button", { name: awb }).click();
  await dialog(page).getByLabel("Note").fill("Billed weight is above the booked weight");
  await dialog(page).getByRole("button", { name: "Save review" }).click();
  await expect(page.getByRole("cell", { name: "Disputed" })).toBeVisible();
  await screenCheck(page);

  await page.goto("/reconciliation/risk");
  await page.getByLabel("Overdue grace (days)").fill("3");
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => db(async (sql) => (await sql<{ d: number }[]>`select overdue_grace_days as d from public.risk_settings where tenant_id = ${TENANT_ONE}`)[0]?.d)).toBe(3);
  await page.getByRole("button", { name: "Run scan now" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Raised \d+ alerts/ })).toBeVisible();
  await screenCheck(page);
});

test("/admin: refused to a workspace admin; platform staff downgrade, support session and suspension", async ({ page, consoleGuard }) => {
  consoleGuard.allow(/403/);
  await signIn(page, "newbie", "/dashboard");
  for (const path of ["/admin", "/admin/tenants", "/admin/jobs", "/admin/flags", "/admin/audit", "/admin/audit-logs"]) {
    expect((await page.goto(path))!.status(), path).toBe(403);
  }

  await switchUser(page, "admin", "/admin");
  await expect(page.getByRole("heading", { name: "Control plane" })).toBeVisible();
  await screenCheck(page);
  await page.goto("/admin/jobs");
  await expect(page.getByRole("heading", { name: "Failed jobs & deliveries" })).toBeVisible();
  await screenCheck(page);
  await page.goto("/admin/flags");
  await expect(page.getByRole("heading", { name: "Feature flags" })).toBeVisible();
  await screenCheck(page);

  await page.goto(`/admin/tenants?tenantId=${TENANT_ONE}`);
  await expect(dialog(page).getByText("Impersonation is blocked")).toBeVisible();
  await expect(dialog(page).getByRole("button", { name: "Start support session" })).toHaveCount(0);

  await page.goto(`/admin/tenants?tenantId=${SANDBOX}`);
  const planOf = () => db(async (sql) => (await sql<{ code: string }[]>`
    select p.code from public.subscriptions s join public.plans p on p.id = s.plan_id where s.tenant_id = ${SANDBOX}`)[0]!.code);
  const drawer = dialog(page);
  // Every tier is offered although no listed workspace holds all of them.
  for (const name of ["Starter", "Growth", "Scale"]) {
    await expect(drawer.getByLabel("Plan", { exact: true }).locator("option", { hasText: name })).toHaveCount(1);
  }
  const change = async (code: string, reason: string) => {
    if ((await planOf()) === code) return;
    await drawer.getByLabel("Plan", { exact: true }).selectOption(code);
    await drawer.getByRole("checkbox").check();
    await drawer.getByPlaceholder("Reason (required, audited)").first().fill(reason);
    await drawer.getByRole("button", { name: "Change plan" }).click();
    await expect.poll(planOf).toBe(code);
  };
  await change("scale", "admin-assisted upgrade for the test");
  await change("starter", "customer asked to move down");
  await screenCheck(page);

  page.once("dialog", (d) => void d.accept("ticket 4711: stock mismatch"));
  await drawer.getByRole("button", { name: "Start support session" }).click();
  await page.waitForURL(/\/dashboard/);
  const banner = page.getByRole("status").filter({ hasText: "Support session for" });
  await expect(banner).toBeVisible();
  await screenCheck(page);
  await page.goto("/catalog");
  await expect(banner).toBeVisible();
  await page.mouse.wheel(0, 2000);
  await expect(banner).toBeInViewport();
  // The admin's own login cannot be changed from inside a customer's workspace.
  await page.goto("/settings/security");
  await expect(page.getByText("Stop the support session to change your own password")).toBeVisible();
  await expect(page.getByLabel("Current password")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Replace authenticator" })).toHaveCount(0);
  await screenCheck(page);
  await banner.getByRole("button", { name: "End support session" }).click();
  await page.waitForURL(/\/admin$/);
  await page.goto("/dashboard");
  await expect(banner).toHaveCount(0);
  await page.goto(`/admin/audit?tenantId=${SANDBOX}&actionPrefix=impersonation.`);
  await expect(page.getByRole("cell", { name: "impersonation.started" }).first()).toBeVisible();
  await expect(page.getByRole("cell", { name: "impersonation.ended" }).first()).toBeVisible();
  await screenCheck(page);

  await page.goto(`/admin/tenants?tenantId=${SANDBOX}`);
  page.once("dialog", (d) => void d.accept("unpaid invoices"));
  await dialog(page).getByRole("button", { name: "Suspend" }).click();
  await expect.poll(() => db(async (sql) => (await sql`select 1 from public.tenants where id = ${SANDBOX} and suspended_at is not null`).length)).toBe(1);

  await switchUser(page, "newbie");
  // An owner needs the second step first, also when the only workspace is suspended.
  await setUpTwoStep(page, credentials("newbie").password);
  await page.waitForURL(/\/onboarding/);
  for (const path of ["/dashboard", "/onboarding", "/procurement"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Workspace suspended" })).toBeVisible();
    await screenCheck(page);
  }
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL(/\/sign-in/);
});

test("an anonymous visitor is sent to sign-in from the new areas", async ({ page }) => {
  for (const path of ["/procurement", "/reconciliation", "/admin/audit-logs"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(`/sign-in\\?next=${encodeURIComponent(path)}`));
  }
});
