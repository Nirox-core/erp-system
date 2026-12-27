import type { Page } from "@playwright/test";
import postgres from "postgres";

import { expect as baseExpect, screenCheck, signIn, test } from "./fixtures";

/**
 * Stage 4: return -> grading without prices -> UPI, card and cash refunds; exchange; marketplace claim; supplier debit note,
 * its PDF and the payables credit; UPI ID and QR code; overdue reminders by hand and the automatic switch.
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
/** Selling price 137.77, cost 41.29, or any money field with a number in what the server sent. */
const MONEY = /137\.77|275\.54|413\.31|41\.29|(?:cost|unit|selling|price|refund|claimed|reimbursed|credit)\w*(?:Price|Amount|Due)\\?":\s*\\?"?\d|lineTotal\\?":\s*\\?"?\d|₹\s?\d/;
const HEADER = "order_ref,order_date,customer_name,customer_phone,shipping_address,city,state,postal_code,payment_type,sku,quantity,unit_price,discount";
const QR = "Scan to pay by UPI";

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
  await page.goto("about:blank");
  await page.context().clearCookies();
  await signIn(page, key, next);
}
const dialog = (page: Page) => page.getByRole("dialog").last();
const csv = (name: string, lines: string[]) => ({ name, mimeType: "text/csv", buffer: Buffer.from(lines.join("\n")) });
const amount = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name)!;

const claimsTab = (page: Page) => page.getByRole("navigation", { name: "Return views" }).getByRole("button", { name: "Marketplace claims" });

type Order = { id: string; number: string };
type Money = { number: string; total: number; paid: number; credited: number; refunded: number; balance: number };

let tag = "";
let today = "";
let box = "";
let milk = ""; // expiry tracked
let store = "";
let supplier = "";
let warehouse = { id: "", code: "" };
let refundOrder: Order;
let swapOrder: Order;
let unpaidOrder: Order;
let claimOrder: Order;
let returnUrl = "";
let refundInvoiceId = "";

const day = (offset: number) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
const orderByRef = (ref: string) =>
  db(async (sql) => (await sql<Order[]>`
    select id, coalesce(order_number, external_order_id) as number from public.orders where tenant_id = ${TENANT_ONE} and (store_order_ref = ${ref} or external_order_id = ${ref})`)[0]!);
const invoiceMoney = (id: string) =>
  db(async (sql) => {
    const [r] = await sql<Record<keyof Money, string>[]>`
      select invoice_number as number, grand_total::text as total, amount_paid::text as paid, amount_credited::text as credited, amount_refunded::text as refunded, balance_due::text as balance
      from public.invoices where id = ${id}`;
    return { number: r!.number, total: +r!.total, paid: +r!.paid, credited: +r!.credited, refunded: +r!.refunded, balance: +r!.balance } satisfies Money;
  });
const stock = (sku: string) =>
  db(async (sql) => (await sql<{ s: string }[]>`
    select concat_ws('/', available::float, reserved::float, damaged::float) as s from public.stock_balances b join public.products p on p.id = b.product_id
    where p.sku = ${sku} and b.warehouse_id = ${warehouse.id}`)[0]!.s);

/** No amount in what the server sent and none on the screen. */
async function expectNoMoney(page: Page) {
  const html = await (await page.request.get(page.url())).text();
  expect(html.match(MONEY)).toBeNull();
  expect((await page.content()).match(MONEY)).toBeNull();
  await expect(page.getByLabel(/refund|claimed amount|reimbursed/i)).toHaveCount(0);
}

async function moveTo(page: Page, order: Order, status: "packed" | "shipped") {
  await page.goto(`/orders?orderId=${order.id}`);
  await dialog(page).getByLabel("Move to").selectOption(status);
  if (status === "shipped") await dialog(page).getByLabel("Tracking number").fill(`AWB-${order.number}`);
  await dialog(page).getByRole("button", { name: "Update status" }).click();
  await expect(dialog(page).getByText("Status updated.")).toBeVisible();
}

/** Issues the tax invoice of an order in its drawer. */
async function bill(page: Page, order: Order): Promise<string> {
  await page.goto(`/orders?orderId=${order.id}`);
  await dialog(page).getByLabel("Document type").selectOption("tax_invoice");
  await dialog(page).getByRole("button", { name: "Issue document" }).click();
  await expect(dialog(page).getByText(/ issued\.$/)).toBeVisible();
  return db(async (sql) => (await sql<{ id: string }[]>`select id from public.invoices where order_id = ${order.id} and invoice_type = 'tax_invoice'`)[0]!.id);
}

/** Opens a return from the order drawer and leaves its own drawer open. */
async function openReturn(page: Page, order: Order, quantities: Record<string, string>, reason: string) {
  await page.goto(`/orders?orderId=${order.id}`);
  await dialog(page).getByRole("link", { name: "New return" }).click();
  await page.waitForURL(/\/returns\?.*orderId=/);
  for (const [sku, quantity] of Object.entries(quantities)) await dialog(page).getByLabel(`Return quantity: ${sku}`).fill(quantity);
  await dialog(page).getByLabel("Reason").fill(reason);
  await dialog(page).getByRole("button", { name: "Open return" }).click();
  await page.waitForURL(/returnId=/);
  await expect(dialog(page).getByRole("form", { name: "Receive and grade" })).toBeVisible();
}

test.beforeAll(async ({}, info) => {
  tag = `${Date.now().toString(36).toUpperCase()}${info.project.name.startsWith("mobile") ? "M" : "D"}`;
  [box, milk, store, supplier] = [`S4-BOX-${tag}`, `S4-MILK-${tag}`, `Return shop ${tag}`, `Box Mill ${tag}`];
  await db(async (sql) => {
    [{ today }] = await sql<{ today: string }[]>`select app.tenant_today(${TENANT_ONE}::uuid)::text as today`;
    [warehouse] = await sql<{ id: string; code: string }[]>`select id, code from public.warehouses where tenant_id = ${TENANT_ONE} order by code limit 1`;
    await sql`insert into public.manual_stores (tenant_id, name) values (${TENANT_ONE}, ${store}), (${TENANT_ONE}, ${`Other ${store}`})`;
    await sql`update public.tenants set upi_id = null, upi_payee_name = null where id = ${TENANT_ONE}`;
  });
});

test("shipped orders to return: products, two order files, invoices", async ({ page }) => {
  await signIn(page, "admin", "/catalog");
  await page.getByRole("button", { name: "Import CSV" }).click();
  await dialog(page).getByLabel(/CSV file/).setInputFiles(
    csv("catalog.csv", [
      "sku,name,barcode,cost_price,selling_price,warehouse_code,stock_qty,bundle_items,batch_number,expiry_date",
      `${box},Gift box ${tag},,41.29,137.77,${warehouse.code},40,,,`,
      `${milk},Milk ${tag},,41.29,137.77,${warehouse.code},10,,LOT-${tag},${day(40)}`,
    ])
  );
  await dialog(page).getByRole("button", { name: "Run dry-run preview" }).click();
  await dialog(page).getByRole("button", { name: "Confirm import" }).click();
  await expect(dialog(page).getByText(/Import complete/)).toBeVisible({ timeout: 90_000 });

  const [r1, r3, fk] = [`WEB-${tag}-1`, `WEB-${tag}-3`, `OD${tag}`];
  const row = (ref: string, sku: string, quantity: number) => `${ref},${today},Buyer ${tag},+91 98765 43210,12 Hill Road,Pune,Maharashtra,411001,prepaid,${sku},${quantity},137.77,0`;
  await page.goto("/orders");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const drawer = dialog(page);
  await drawer.getByLabel("File from").selectOption("generic");
  await drawer.getByLabel("Store", { exact: true }).selectOption({ label: store });
  await drawer.getByLabel("Ships from").selectOption(warehouse.id);
  await drawer.getByLabel("CSV file").setInputFiles(csv("web.csv", [HEADER, row(r1, box, 2), row(r1, milk, 1), row(r3, box, 1)]));
  await drawer.getByRole("button", { name: "Check file" }).click();
  await drawer.getByRole("button", { name: "Import 2 orders" }).click();
  await expect(drawer.getByText("2 orders imported.")).toBeVisible();

  await page.goto("/orders");
  await page.getByRole("button", { name: "Import CSV" }).click();
  await dialog(page).getByLabel("File from").selectOption("flipkart");
  await dialog(page).getByLabel("Ships from").selectOption(warehouse.id);
  await dialog(page).getByLabel("CSV file").setInputFiles(csv("flipkart.csv", ["Order Id,SKU,Quantity,Selling Price Per Item,State", `${fk},${box},2,137.77,Maharashtra`]));
  await dialog(page).getByRole("button", { name: "Check file" }).click();
  await dialog(page).getByRole("button", { name: "Import 1 order" }).click();
  await expect(dialog(page).getByText("1 order imported.")).toBeVisible();

  // A phone order: the buyer is ours, so there is no marketplace to claim from.
  await page.goto("/orders");
  await page.getByRole("button", { name: "New order" }).click();
  await dialog(page).getByLabel("Add SKU").fill(box);
  await dialog(page).getByLabel("Add SKU").press("Enter");
  await dialog(page).getByLabel("Quantity").fill("2");
  await dialog(page).getByLabel("Customer name").fill(`Phone buyer ${tag}`);
  await dialog(page).getByLabel("Confirm and reserve stock").check();
  await dialog(page).getByRole("button", { name: "Create order" }).click();
  await page.waitForURL(/orderId=/);
  const phoneId = param(page, "orderId");
  swapOrder = await db(async (sql) => (await sql<Order[]>`select id, order_number as number from public.orders where id = ${phoneId}`)[0]!);

  [refundOrder, unpaidOrder, claimOrder] = [await orderByRef(r1), await orderByRef(r3), await orderByRef(fk)];
  // The order file has no e-mail column; the reminder needs one on the invoice.
  await db((sql) => sql`update public.orders set customer_email = 'buyer@example.test' where id = ${unpaidOrder.id}`);
  for (const order of [refundOrder, swapOrder, claimOrder]) await moveTo(page, order, "shipped");
  refundInvoiceId = await bill(page, refundOrder);
  await page.goto(`/invoices?invoiceId=${refundInvoiceId}`);
  await dialog(page).getByLabel("Payment method").selectOption("upi");
  await dialog(page).getByLabel("Amount", { exact: true }).fill((await invoiceMoney(refundInvoiceId)).total.toFixed(2));
  await dialog(page).getByRole("button", { name: "Record receipt" }).click();
  await expect(dialog(page).getByText("Receipt recorded.")).toBeVisible();
  // Nothing to return before it left the building.
  await page.goto(`/orders?orderId=${unpaidOrder.id}`);
  await expect(dialog(page).getByLabel("Move to")).toBeVisible();
  await expect(dialog(page).getByRole("link", { name: "New return" })).toHaveCount(0);
});

test("return and grading as warehouse staff: no price, refund or claim anywhere", async ({ page }) => {
  await signIn(page, "warehouse", "/returns");
  await expect(page.getByRole("heading", { level: 1, name: "Returns" })).toBeVisible();
  await expect(claimsTab(page)).toHaveCount(0);
  await screenCheck(page);

  // Found by its number; more than was shipped is refused by the server and nothing is created.
  await page.getByRole("button", { name: "New return" }).click();
  await dialog(page).getByLabel("Find the order").fill(refundOrder.number);
  await dialog(page).getByRole("button", { name: "Find", exact: true }).click();
  await dialog(page).getByRole("button", { name: `Choose ${refundOrder.number}` }).click();
  await expect(dialog(page).getByLabel(`Return quantity: ${box}`)).toBeVisible();
  await expectNoMoney(page);
  await dialog(page).getByRole("button", { name: "Open return" }).click();
  await expect(dialog(page).getByText("Enter a quantity on at least one item.")).toBeVisible();
  await dialog(page).getByLabel(`Return quantity: ${box}`).fill("9");
  await dialog(page).getByLabel("Reason").fill("does not fit");
  await dialog(page).getByRole("button", { name: "Open return" }).click();
  await expect(dialog(page).getByText("That's more than can still come back. It may be on another open return. Check the quantities.")).toBeVisible();
  await screenCheck(page);

  await openReturn(page, refundOrder, { [box]: "2", [milk]: "1" }, "does not fit");
  returnUrl = `/returns?returnId=${param(page, "returnId")}`;
  await expectNoMoney(page);
  const form = dialog(page).getByRole("form", { name: "Receive and grade" });
  await expect(form.getByText("Units from an expired batch always go to damaged stock, even when you grade them good.")).toBeVisible();
  await form.getByLabel(`Good: ${box}`).fill("2");
  await form.getByLabel(`Damaged: ${box}`).fill("1");
  await expect(form.getByText("That's more than is still to come back.")).toBeVisible();
  await expect(form.getByRole("button", { name: "Save grading" })).toBeDisabled();
  await form.getByLabel(`Good: ${box}`).fill("1");
  await form.getByLabel(`Good: ${milk}`).fill("1");
  await expect(form.getByText(`Batches for ${milk}`)).toBeVisible();
  await expect(form.getByLabel("Batch", { exact: true }).locator("option", { hasText: `LOT-${tag}` })).toHaveCount(1);
  await screenCheck(page);
  const before = await stock(box);
  await form.getByRole("button", { name: "Save grading" }).click();
  await expect(dialog(page).getByText("2 good and 1 damaged received.")).toBeVisible();
  await expect(dialog(page).getByText("Graded", { exact: true })).toBeVisible();
  const [good, reserved, damaged] = before.split("/").map(Number);
  expect(await stock(box)).toBe([good! + 1, reserved, damaged! + 1].join("/"));
  expect(await stock(milk)).toBe("10/0/0");
  await expect(dialog(page).getByRole("form", { name: "Resolve" })).toHaveCount(0);
  await expect(dialog(page).getByRole("form", { name: "Cancel or reject" })).toHaveCount(0);
  await expectNoMoney(page);
  await screenCheck(page);
  await page.goto(`/returns?q=${refundOrder.number}`);
  await expect(page.getByRole("button", { name: /^RET/ }).first()).toBeVisible();
  await expectNoMoney(page);
  await screenCheck(page);
});

test("UPI refund needs its UTR and updates the invoice; card and cash pay the rest", async ({ page }) => {
  await signIn(page, "ops", returnUrl);
  const resolve = dialog(page).getByRole("form", { name: "Resolve" });
  const { total, number } = await invoiceMoney(refundInvoiceId);
  const invoiceId = refundInvoiceId;
  await expect(resolve.getByText("To pay back")).toBeVisible();
  await expect(resolve).toContainText(amount(total));
  await resolve.getByRole("button", { name: "Refund and close" }).click();
  await expect(resolve.getByText("Choose how the buyer was paid back.")).toBeVisible();
  await resolve.getByLabel("Refund method").selectOption("upi");
  await resolve.getByLabel("Refund amount (INR)").fill("100.5");
  await resolve.getByRole("button", { name: "Refund and close" }).click();
  await expect(resolve.getByText("Enter the UTR, card or bank reference of this refund.")).toBeVisible();
  expect((await invoiceMoney(invoiceId)).refunded).toBe(0);
  await screenCheck(page);
  await resolve.getByLabel("UTR or reference").fill(`UTR${tag}`);
  await resolve.getByRole("button", { name: "Refund and close" }).click();
  await expect(dialog(page).getByText(/^Credit note .+ issued and .*100\.50 refunded\.$/)).toBeVisible();
  await expect(dialog(page).getByText("Resolved", { exact: true })).toBeVisible();
  await expect(dialog(page).getByRole("region", { name: "Refunds" })).toContainText(`UTR${tag}`);
  expect(await invoiceMoney(invoiceId)).toMatchObject({ credited: total, refunded: 100.5 });
  await screenCheck(page);

  // The invoice: too much is refused, a card refund goes through.
  await page.goto(`/invoices?invoiceId=${invoiceId}`);
  const onInvoice = dialog(page).getByRole("form", { name: "Record a refund" });
  await expect(onInvoice).toContainText(`Owed to buyer: ₹${amount(total - 100.5)}`);
  await onInvoice.getByLabel("Refund method").selectOption("card");
  await onInvoice.getByLabel("UTR or reference").fill(`CARD${tag}`);
  await onInvoice.getByLabel("Refund amount (INR)").fill("99999");
  await onInvoice.getByRole("button", { name: "Record refund" }).click();
  await expect(onInvoice.getByRole("alert")).toBeVisible();
  await onInvoice.getByLabel("Refund amount (INR)").fill("50");
  await onInvoice.getByLabel("Refund method").selectOption("upi");
  await onInvoice.getByLabel("UTR or reference").fill(`utr${tag}`);
  await onInvoice.getByRole("button", { name: "Record refund" }).click();
  await expect(onInvoice.getByText(/^This reference is already on another refund of this invoice/)).toBeVisible();
  await onInvoice.getByLabel("Refund method").selectOption("card");
  await onInvoice.getByLabel("UTR or reference").fill(`CARD${tag}`);
  await onInvoice.getByRole("button", { name: "Record refund" }).click();
  await expect(page.getByText(`recorded on ${number}.`)).toBeVisible();
  await expect(dialog(page).getByText(`CARD${tag}`)).toBeVisible();
  await expect(onInvoice).toContainText(`Owed to buyer: ₹${amount(total - 150.5)}`);
  await screenCheck(page);

  // The order: what is left, in cash. Then nothing is owed and the form is gone.
  await page.goto(`/orders?orderId=${refundOrder.id}`);
  const onOrder = dialog(page).getByRole("form", { name: "Record a refund" });
  await onOrder.getByLabel("Refund method").selectOption("cash");
  await expect(onOrder.getByLabel("UTR or reference")).toHaveCount(0);
  await screenCheck(page);
  await onOrder.getByRole("button", { name: "Record refund" }).click();
  await expect(onOrder).toHaveCount(0);
  await expect(dialog(page).getByRole("region", { name: "Refunds" }).getByRole("listitem")).toHaveCount(3);
  expect(await invoiceMoney(invoiceId)).toMatchObject({ refunded: total, balance: 0 });
  await page.goto(`/invoices?invoiceId=${invoiceId}`);
  await expect(dialog(page).getByRole("region", { name: "Refunds" }).getByRole("listitem")).toHaveCount(3);
  await expect(dialog(page).getByRole("form", { name: "Record a refund" })).toHaveCount(0);
  await screenCheck(page);
});

test("exchange: a free replacement order linked from the return", async ({ page }) => {
  await signIn(page, "ops", "/returns");
  await openReturn(page, swapOrder, { [box]: "1" }, "wrong colour");
  await expect(dialog(page).getByText(/issue it from the order before the last goods are graded/)).toBeVisible();
  await dialog(page).getByLabel(`Good: ${box}`).fill("1");
  await dialog(page).getByRole("button", { name: "Save grading" }).click();
  const resolve = dialog(page).getByRole("form", { name: "Resolve" });
  // Without an invoice there is nothing to credit yet.
  await expect(resolve.getByText(/^This order has no tax invoice, so no credit note or refund can be recorded\./)).toBeVisible();
  await expect(resolve.getByRole("button", { name: "Refund and close" })).toBeDisabled();
  await resolve.getByRole("button", { name: "Exchange", exact: true }).click();
  await expect(resolve.getByRole("button", { name: "Marketplace claim" })).toHaveCount(0);
  await expect(resolve.getByRole("listitem").filter({ hasText: box })).toBeVisible();
  await screenCheck(page);
  await resolve.getByRole("button", { name: "Create replacement order" }).click();
  await expect(dialog(page).getByText(/^Replacement order .+ created\.$/)).toBeVisible();
  const [swap] = await db((sql) => sql<{ id: string; status: string; total: number; number: string }[]>`
    select o.id, o.status::text as status, o.grand_total::float as total, o.order_number as number
    from public.orders o join public.return_requests r on r.replacement_order_id = o.id where r.order_id = ${swapOrder.id}`);
  expect(swap).toMatchObject({ status: "confirmed", total: 0 });
  await screenCheck(page);
  await dialog(page).getByRole("link", { name: swap!.number }).click();
  await page.waitForURL(`**/orders?orderId=${swap!.id}`);
  await expect(dialog(page).getByText(box).first()).toBeVisible();

  // One unit is left on the order. Cancelled before anything arrives, it can be asked back again.
  await openReturn(page, swapOrder, { [box]: "1" }, "second thoughts");
  const close = dialog(page).getByRole("form", { name: "Cancel or reject" });
  await close.getByLabel("Reason for closing").fill("buyer keeps it");
  await close.getByRole("button", { name: "Close return" }).click();
  await expect(dialog(page).getByText("Return closed.")).toBeVisible();
  await expect(dialog(page).getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(close).toHaveCount(0);
});

test("marketplace claim: draft, submitted, under review, approved, reimbursed", async ({ page }) => {
  await signIn(page, "warehouse", "/returns");
  await openReturn(page, claimOrder, { [box]: "2" }, "arrived broken");
  const url = `/returns?returnId=${param(page, "returnId")}`;
  await dialog(page).getByLabel(`Damaged: ${box}`).fill("2");
  await dialog(page).getByRole("button", { name: "Save grading" }).click();
  await expect(dialog(page).getByText("0 good and 2 damaged received.")).toBeVisible();

  await switchUser(page, "ops", url);
  const resolve = dialog(page).getByRole("form", { name: "Resolve" });
  await expect(resolve.getByText(/closing it records no refund or credit note/)).toBeVisible();
  await resolve.getByRole("button", { name: "Marketplace claim" }).click();
  await resolve.getByLabel("Claimed amount (INR)").fill("99999");
  await resolve.getByLabel("Evidence notes").fill("Photos of the crushed parcel");
  await resolve.getByRole("button", { name: "Open claim" }).click();
  await expect(resolve.getByText("Enter an amount above zero, up to the order total.")).toBeVisible();
  await screenCheck(page);
  await resolve.getByLabel("Claimed amount (INR)").fill("200");
  await resolve.getByRole("button", { name: "Open claim" }).click();
  await expect(dialog(page).getByText("Claim opened.")).toBeVisible();

  const claim = dialog(page).getByRole("region", { name: "Marketplace claim" });
  const step = async (status: string, fill?: () => Promise<void>) => {
    await claim.getByLabel("New status").selectOption({ label: status });
    await fill?.();
    await claim.getByRole("button", { name: "Save claim" }).click();
    await expect(claim.getByText(status, { exact: true }).first()).toBeVisible();
  };
  // A claim cannot be sent without its number, and money cannot arrive before the approval.
  await claim.getByLabel("New status").selectOption({ label: "Submitted" });
  await claim.getByRole("button", { name: "Save claim" }).click();
  await expect(claim.getByRole("alert")).toBeVisible();
  await expect(claim.getByLabel("New status").locator("option", { hasText: "Reimbursed" })).toHaveCount(0);
  await step("Submitted", () => claim.getByLabel("Claim number").fill(`SPF-${tag}`));
  await expect(claim.getByLabel("New status")).toContainText("Keep: Submitted");
  await step("Under review");
  await expect(claim.getByLabel("New status")).toContainText("Keep: Under review");
  await step("Approved");
  await expect(claim.getByLabel("New status")).toContainText("Keep: Approved");
  await screenCheck(page);
  await step("Reimbursed", () => claim.getByLabel("Reimbursed amount (INR)").fill("180"));
  await expect(claim.getByRole("form")).toHaveCount(0);
  await expect(claim).toContainText("₹180.00");
  await expect(dialog(page).getByText("Resolved", { exact: true })).toBeVisible();
  await screenCheck(page);

  // Viewers read the claims and change nothing; a sales rep has no claims view.
  await switchUser(page, "viewer", `/returns?tab=claims&q=SPF-${tag}`);
  await expect(page.getByText(`SPF-${tag}`)).toBeVisible();
  await expect(claimsTab(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "New return" })).toHaveCount(0);
  await screenCheck(page);
  await page.goto(url);
  await expect(dialog(page).getByRole("region", { name: "Marketplace claim" })).toBeVisible();
  await expect(dialog(page).getByRole("form")).toHaveCount(0);
  await switchUser(page, "sales", "/returns?tab=claims");
  await expect(page.getByRole("heading", { level: 1, name: "Returns" })).toBeVisible();
  await expect(claimsTab(page)).toHaveCount(0);
  await page.goto(url);
  await expect(page.getByText("That return isn't available.")).toBeVisible();
});

test("supplier return: draft without a PDF, issued debit note, supplier credit in payables, 403 for others", async ({ page, consoleGuard }) => {
  consoleGuard.allow(/403/);
  await signIn(page, "ops", "/procurement/suppliers");
  await page.getByRole("button", { name: "Add supplier" }).click();
  await dialog(page).getByLabel("Supplier name").fill(supplier);
  await dialog(page).getByLabel("Currency").fill("INR");
  await dialog(page).getByRole("button", { name: "Save" }).click();
  await expect.poll(() => db(async (sql) => (await sql`select 1 from public.suppliers where name = ${supplier}`).length)).toBe(1);

  await page.goto("/procurement");
  await page.getByRole("button", { name: "New purchase order" }).click();
  await dialog(page).getByLabel("Supplier").selectOption({ label: supplier });
  await dialog(page).getByLabel("Search SKU").fill(box);
  await dialog(page).getByRole("option").filter({ hasText: box }).getByRole("button").click();
  await dialog(page).getByLabel("Quantity").fill("10");
  await dialog(page).getByLabel("Unit price").fill("40");
  // Starts with the item's own rate; this supplier charges no tax.
  await expect(dialog(page).getByLabel("Tax %")).not.toHaveValue("0");
  await dialog(page).getByLabel("Tax %").fill("0");
  await dialog(page).getByRole("button", { name: "Save changes" }).click();
  await page.waitForURL(/poId=/);
  const poId = param(page, "poId");
  await dialog(page).getByRole("button", { name: "Send to supplier" }).click();
  await expect(dialog(page).getByRole("button", { name: "Receive goods" })).toBeVisible();
  await expect(dialog(page).getByRole("link", { name: "Return goods to supplier" })).toHaveCount(0);
  await dialog(page).getByRole("button", { name: "Receive goods" }).click();
  await dialog(page).getByLabel("Quantity to receive").fill("10");
  await dialog(page).getByRole("button", { name: "Confirm receipt" }).click();
  await expect(dialog(page).getByText(/posted\./)).toBeVisible();
  // Paid in full, so what goes back becomes a credit.
  await page.goto(`/procurement?poId=${poId}`);
  await dialog(page).getByLabel("Amount (INR)").fill("400");
  await dialog(page).getByRole("button", { name: "Record payment" }).click();
  await expect(page.locator("[data-toast-item='success']").filter({ hasText: "Payment recorded." })).toBeVisible();

  await dialog(page).getByRole("link", { name: "Return goods to supplier" }).click();
  await page.waitForURL(/\/procurement\/debit-notes\?.*forPo=/);
  const line = dialog(page).getByRole("group", { name: `Item 1: ${box}` });
  await expect(line.getByLabel("Unit cost")).toHaveValue("40");
  await dialog(page).getByRole("button", { name: "Save draft" }).click();
  await expect(dialog(page).getByText("Enter a quantity on at least one item.")).toBeVisible();
  await line.getByLabel("Quantity").fill("11");
  await dialog(page).getByRole("button", { name: "Save draft" }).click();
  await expect(dialog(page).getByRole("alert")).toBeVisible();
  await line.getByLabel("Quantity").fill("3");
  await screenCheck(page);
  const before = (await stock(box)).split("/").map(Number);
  await dialog(page).getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(/debitNoteId=/);
  const noteId = param(page, "debitNoteId");

  await expect(dialog(page).getByRole("button", { name: "Issue debit note" })).toBeVisible();
  await expect(dialog(page).getByRole("link", { name: "Download debit note PDF" })).toHaveCount(0);
  expect((await page.request.get(`/procurement/debit-notes/${noteId}/pdf`)).status()).toBe(409);
  expect((await stock(box)).split("/").map(Number)).toEqual(before);
  await screenCheck(page);
  await dialog(page).getByRole("button", { name: "Issue debit note" }).click();
  await expect(dialog(page)).toContainText("An issued debit note is final");
  await screenCheck(page);
  await dialog(page).getByRole("button", { name: "Issue now" }).click();
  await expect(page.getByText(/^Debit note DN-\d+ issued\.$/)).toBeVisible();
  expect((await stock(box)).split("/").map(Number)).toEqual([before[0]! - 3, before[1], before[2]]);
  await expect(page.getByRole("button", { name: "Cancel draft" })).toHaveCount(0);
  const link = page.getByRole("link", { name: "Download debit note PDF" });
  await expect(link).toBeVisible();
  const pdf = await page.request.get((await link.getAttribute("href"))!);
  expect(pdf.headers()["content-type"]).toBe("application/pdf");
  expect((await pdf.body()).toString("latin1")).toContain(supplier);
  const opened = await db((sql) => sql`select 1 from public.audit_logs where tenant_id = ${TENANT_ONE} and action = 'document.opened' and entity_id = ${noteId}`);
  expect(opened).toHaveLength(1);
  await screenCheck(page);

  // A second draft is cancelled: no number, no stock movement.
  await page.goto(`/procurement/debit-notes?new=1&forSupplier=${await db(async (sql) => (await sql<{ id: string }[]>`select id from public.suppliers where name = ${supplier}`)[0]!.id)}&forPo=${poId}`);
  await dialog(page).getByRole("group", { name: `Item 1: ${box}` }).getByLabel("Quantity").fill("1");
  await dialog(page).getByRole("button", { name: "Save draft" }).click();
  await page.waitForURL(/debitNoteId=/);
  await dialog(page).getByRole("button", { name: "Cancel draft" }).click();
  await dialog(page).getByRole("button", { name: "Cancel the draft" }).click();
  await expect(page.getByText("Draft cancelled.")).toBeVisible();
  expect((await stock(box)).split("/").map(Number)[0]).toBe(before[0]! - 3);
  await page.goto(`/procurement/debit-notes?q=${encodeURIComponent(supplier)}`);
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await screenCheck(page);

  await page.goto("/reconciliation");
  const credits = page.getByRole("region", { name: "Supplier credits" });
  await expect(credits.getByRole("row").filter({ hasText: supplier })).toContainText("₹120.00");
  await expect(credits.locator("dl")).toContainText(/₹/);
  await screenCheck(page);

  for (const who of ["warehouse", "sales", "viewer"] as const) {
    await switchUser(page, who);
    await expect(page.locator('a[href^="/procurement/debit-notes"]')).toHaveCount(0);
    expect((await page.goto("/procurement/debit-notes"))!.status(), who).toBe(403);
    expect((await page.goto(`/procurement/debit-notes?debitNoteId=${noteId}`))!.status(), who).toBe(403);
    expect((await page.request.get(`/procurement/debit-notes/${noteId}/pdf`)).status(), who).toBe(403);
  }
});

test("UPI ID: the invoice PDF gets the QR code, and clearing the ID removes it", async ({ page }) => {
  await signIn(page, "admin", "/settings");
  const invoiceId = await bill(page, unpaidOrder);
  const pdf = async () => (await (await page.request.get(`/invoices/${invoiceId}/pdf?format=a4`)).body()).toString("latin1");
  expect(await pdf()).not.toContain(QR);
  await page.goto(`/invoices?invoiceId=${invoiceId}`);
  await expect(dialog(page).getByText("No UPI QR code on the PDF, because no UPI ID is set.")).toBeVisible();
  await screenCheck(page);
  await dialog(page).getByRole("link", { name: "Add a UPI ID in Business Profile" }).click();
  await page.waitForURL("**/settings#business-profile");

  const save = async (upiId: string, payee: string) => {
    await page.getByLabel("UPI ID").fill(upiId);
    await page.getByLabel("Payee name shown in the payment app").fill(payee);
    await page.locator("#business-profile").getByRole("button", { name: /save/i }).click();
  };
  const saved = () => db(async (sql) => (await sql<{ upi_id: string | null }[]>`select upi_id from public.tenants where id = ${TENANT_ONE}`)[0]!.upi_id);
  await save("not a upi id", "");
  await expect(page.getByText("Enter a UPI ID like shopname@okaxis.", { exact: true })).toBeVisible();
  await screenCheck(page);
  await save("founder.shop@okaxis", "Founder & Sons");
  await expect.poll(saved).toBe("founder.shop@okaxis");

  await page.goto(`/invoices?invoiceId=${invoiceId}`);
  await expect(dialog(page).getByText("UPI QR code on the PDF. The buyer can scan it to pay the balance.")).toBeVisible();
  await screenCheck(page);
  const withCode = await pdf();
  expect(withCode).toContain(QR);
  expect(withCode).toContain("founder.shop@okaxis");

  await page.goto("/settings");
  await save("", "");
  await expect.poll(saved).toBeNull();
  expect(await pdf()).not.toContain(QR);
  await switchUser(page, "ops", `/invoices?invoiceId=${invoiceId}`);
  await expect(dialog(page).getByText("A Tenant Admin can add one in Business Profile.")).toBeVisible();
});

test("overdue reminders: e-mail once in three days, WhatsApp link, automatic switch", async ({ page, consoleGuard }) => {
  consoleGuard.allow(/403/);
  const [invoice] = await db((sql) => sql<{ id: string; number: string }[]>`
    update public.invoices set due_date = ${today}::date - 9 where order_id = ${unpaidOrder.id} and invoice_type = 'tax_invoice' returning id, invoice_number as number`);
  await signIn(page, "ops", "/invoices");
  await page.getByRole("button", { name: "Overdue reminders" }).click();
  await dialog(page).getByLabel("Search").fill(invoice!.number);
  await dialog(page).getByRole("button", { name: "Find", exact: true }).click();
  await page.waitForURL(/remindQ=/);
  const item = dialog(page).getByRole("listitem", { name: invoice!.number });
  await expect(item).toContainText("9 days overdue");
  await expect(item).toContainText("No reminder sent yet");
  await screenCheck(page);

  const email = item.getByRole("button", { name: `Send Email Reminder for ${invoice!.number}` });
  // A second tab, open since before the first reminder.
  const stale = await page.context().newPage();
  await stale.goto(page.url());
  const staleItem = stale.getByRole("listitem", { name: invoice!.number });
  const staleEmail = staleItem.getByRole("button", { name: `Send Email Reminder for ${invoice!.number}` });
  await expect(staleEmail).toBeEnabled();
  await email.click();
  await expect(item.getByText(`Reminder for ${invoice!.number} recorded but not delivered. Live email is off for this workspace.`)).toBeVisible();
  await expect(item).toContainText("1 reminder sent");
  await expect(email).toBeDisabled();
  await expect(item).toContainText("Next email possible");
  await staleEmail.click();
  await expect(staleItem.getByText(/^This buyer got a reminder for this invoice less than 3 days ago/)).toBeVisible();
  await expect(staleEmail).toBeDisabled();
  await stale.close();
  expect(await db(async (sql) => (await sql`select 1 from public.invoice_payment_reminders where invoice_id = ${invoice!.id} and channel = 'email'`).length)).toBe(1);
  await screenCheck(page);

  // The address the button opens is caught, so the test never leaves this server.
  await page.evaluate(() => {
    window.open = (...args) => {
      document.documentElement.dataset.opened = JSON.stringify(args);
      return null;
    };
  });
  await item.getByRole("button", { name: `Share via WhatsApp for ${invoice!.number}` }).click();
  const anchor = item.getByRole("link", { name: "Open WhatsApp" });
  await expect(anchor).toHaveAttribute("href", /^https:\/\/wa\.me\/919876543210\?text=/);
  await expect(anchor).toHaveAttribute("rel", "noopener noreferrer");
  const [url, target, features] = JSON.parse((await page.locator("html").getAttribute("data-opened"))!) as string[];
  expect(url).toBe(await anchor.getAttribute("href"));
  expect([target, features]).toEqual(["_blank", "noopener,noreferrer"]);
  await screenCheck(page);

  await switchUser(page, "viewer", "/invoices?reminders=1");
  await expect(page.getByRole("heading", { level: 1, name: "Invoice vault" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Overdue reminders" })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await switchUser(page, "admin", "/settings/notifications/rules");
  const toggle = page.getByLabel("Send overdue reminders automatically");
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText("Waits 3 days between reminders for the same invoice.")).toBeVisible();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
  await screenCheck(page);
  await page.reload();
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
});
