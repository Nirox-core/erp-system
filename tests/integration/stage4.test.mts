/**
 * Integration: Stage 4 backend with real Supabase sessions, withTenant() transactions and server actions:
 *   return -> UPI refund, return -> exchange order, marketplace claim, supplier debit note + PDF + payables,
 *   UPI QR on invoice PDFs, payment reminders. Mutates the local database only (`npm run test:db` resets it).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.94" }) },
});
mock.module("next/cache", { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (url: string) => {
      throw new RedirectSignal(url);
    },
    notFound: () => {
      throw new Error("notFound");
    },
    forbidden: () => {
      throw new Error("forbidden");
    },
  },
});

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
// No e-mail leaves this test, whatever the shell has set.
delete process.env.RESEND_API_KEY;

const { getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const imports = await import("@/app/(dashboard)/orders/import-actions");
const invoices = await import("@/app/(dashboard)/invoices/actions");
const reminders = await import("@/app/(dashboard)/invoices/reminder-actions");
const invoicePdf = await import("@/app/(dashboard)/invoices/[invoiceId]/pdf/route");
const returns = await import("@/app/(dashboard)/returns/actions");
const procurement = await import("@/app/(dashboard)/procurement/actions");
const debit = await import("@/app/(dashboard)/procurement/debit-notes/actions");
const debitPdf = await import("@/app/(dashboard)/procurement/debit-notes/[id]/pdf/route");
const settings = await import("@/app/(dashboard)/settings/actions");
const notify = await import("@/app/(dashboard)/settings/notifications/actions");
const rq = await import("@/lib/returns/queries");
const sr = await import("@/lib/procurement/supplier-returns");
const pq = await import("@/lib/procurement/queries");
const { listOverdueInvoicesForReminder } = await import("@/lib/invoices/reminders");
const { getBusinessProfile } = await import("@/lib/tenant/queries");
const { runNotificationWorker } = await import("@/lib/notifications/worker");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
const jars = new Map<string, CookieJar>();
let creds: Map<string, { email: string; password: string }>;

async function as(who: string): Promise<void> {
  let jar = jars.get(who);
  if (!jar) {
    const c = creds.get(who);
    assert.ok(c, `dev user ${who}`);
    jar = await signInJar(c.email, c.password);
    jars.set(who, jar);
  }
  requestState.jar = jar;
}
function ok<T>(res: { ok: boolean; data?: T }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.data as T;
}
function denied(res: { ok: boolean; error?: string; detail?: string | null }, error: string, detail?: string): void {
  assert.equal(res.ok, false, "expected a refusal");
  assert.equal(res.error, error, JSON.stringify(res));
  if (detail !== undefined) assert.equal(res.detail, detail, JSON.stringify(res));
}
const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it4-${label}-${randomUUID()}`;
let today: string;
let wh: string;
let box: string;

/** Serial connects: the Docker port proxy on Windows drops simultaneous cold connects. */
async function warmPool(): Promise<void> {
  const held: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    held.push(getClient()`select pg_sleep(1.5)`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await Promise.all(held);
}
async function audits(action: string, entityId: string): Promise<{ metadata: Record<string, unknown>; text: string; actor_type: string }[]> {
  return [...(await owner<{ metadata: Record<string, unknown>; text: string; actor_type: string }[]>`
    select metadata, actor_type, row_to_json(a)::text as text from public.audit_logs a where action = ${action} and entity_id = ${entityId}`)];
}
const keysOf = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(keysOf) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : []);
/** No money field reaches the warehouse: the only key allowed is `money` itself, set to null. */
const noMoney = (v: unknown) => assert.deepEqual(keysOf(v).filter((k) => k !== "money" && /price|cost|total|margin|currency|discount|tax|amount|refund|quote|claim/i.test(k)), []);
const boxStock = async () => {
  const [b] = await owner<{ s: string }[]>`select concat_ws('/', available::float, reserved::float, damaged::float) as s from public.stock_balances where product_id = ${box} and warehouse_id = ${wh}`;
  return b.s;
};
async function move(orderId: string, toStatus: "packed" | "shipped") {
  const [o] = await owner<{ updated_at: string }[]>`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at from public.orders where id = ${orderId}`;
  ok(await orders.transitionOrderAction({ orderId, toStatus, expectedUpdatedAt: o.updated_at, reason: null, idempotencyKey: key("move") }));
}
async function sell(quantity: string, extra: Record<string, unknown> = {}): Promise<{ orderId: string; itemId: string }> {
  const input = {
    channel: "manual", warehouseId: wh, b2bAccountId: null, paymentType: "prepaid", currency: "INR", taxProfileId: null, placeOfSupply: "27",
    customer: { name: `Stage4 ${RUN}`, phone: "98765 43210", email: "buyer@example.test", taxId: null }, billingAddress: { countryCode: "IN" }, shippingAddress: { countryCode: "IN" },
    slaDueAt: null, reverseCharge: false, notes: null, confirm: true, idempotencyKey: key("ord"),
    lines: [{ productId: box, quantity, unitPrice: "100", description: null, hsnSac: null, taxCode: null }], ...extra,
  };
  const { orderId } = ok(await orders.createOrderAction(input as unknown as Parameters<typeof orders.createOrderAction>[0]));
  const [item] = await owner<{ id: string }[]>`select id from public.order_items where order_id = ${orderId}`;
  return { orderId, itemId: item.id };
}
async function ship(orderId: string): Promise<void> {
  await move(orderId, "packed");
  await move(orderId, "shipped");
}
const invoiceRow = async (id: string) => (await owner<{ number: string; total: string; paid: string; refunded: string; credited: string; balance: string }[]>`
  select invoice_number as number, grand_total::text as total, amount_paid::text as paid, amount_refunded::text as refunded, amount_credited::text as credited, balance_due::text as balance
  from public.invoices where id = ${id}`)[0];
async function bill(orderId: string, paid: boolean): Promise<string> {
  const { invoiceId } = ok(await invoices.issueInvoiceAction({ orderId, documentType: "tax_invoice", dueDate: null, overrideCredit: false, notes: null, idempotencyKey: key("inv") }));
  if (paid) ok(await invoices.recordPaymentAction({ invoiceId, method: "upi", amount: (await invoiceRow(invoiceId)).total, reference: "IN-1", idempotencyKey: key("pay") }));
  return invoiceId;
}
/** Opens a return as the warehouse and grades all of it. */
async function graded(o: { orderId: string; itemId: string }, good: string, damaged: string) {
  const quantity = String(Number(good) + Number(damaged));
  const { returnRequestId } = ok(await returns.createReturnRequestAction({ orderId: o.orderId, reason: "does not fit", items: [{ orderItemId: o.itemId, quantity }], idempotencyKey: key("ret") }));
  const d = await rq.getReturnRequestDetail(returnRequestId);
  assert.ok(d);
  const r = ok(await returns.receiveReturnRequestAction({
    returnRequestId, expectedUpdatedAt: d.updatedAt, items: [{ itemId: d.items[0].id, goodQty: good, damagedQty: damaged }], idempotencyKey: key("rec"),
  }));
  assert.equal(r.status, "inspected");
  return { returnRequestId, expectedUpdatedAt: r.updatedAt };
}
async function pdfText(res: Response): Promise<string> {
  assert.equal(res.status, 200, await (res.status === 200 ? "" : res.text()));
  assert.equal(res.headers.get("content-type"), "application/pdf");
  assert.match(res.headers.get("cache-control") ?? "", /no-store/);
  const text = Buffer.from(await res.arrayBuffer()).toString("latin1");
  assert.ok(text.startsWith("%PDF-"));
  return text;
}
const openInvoice = (id: string) => invoicePdf.GET(new Request(`http://localhost/invoices/${id}/pdf`), { params: Promise.resolve({ invoiceId: id }) }).then(pdfText);
const openDebitNote = (id: string) => debitPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ id }) });

before(async () => {
  await warmPool();
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  [{ today }] = await owner<{ today: string }[]>`select app.tenant_today(${TENANT_ONE}::uuid)::text as today`;
  [{ id: wh }] = await owner<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at limit 1`;
  await as("ops");
  box = ok(await catalog.createProductAction({ sku: `RBOX-${RUN}`, name: "Stage 4 box", sellingPrice: "100", costPrice: "41.25" })).productId;
  ok(await inventory.adjustStockAction({ warehouseId: wh, productId: box, movementType: "receipt", quantityDelta: "60", idempotencyKey: key("in") }));
});

after(async () => {
  await owner.end();
  await closeAnonymousPools();
  await getClient().end({ timeout: 5 });
});

describe("Stage 4: returns desk", { concurrency: false }, () => {
  it("return -> grading without money -> UPI refund, the rest later, never more than is owed", async () => {
    await as("ops");
    const o = await sell("4");
    await ship(o.orderId);
    const invoiceId = await bill(o.orderId, true);
    const before = await invoiceRow(invoiceId);

    await as("sales");
    denied(await returns.createReturnRequestAction({ orderId: o.orderId, reason: "not mine", items: [{ orderItemId: o.itemId, quantity: "1" }], idempotencyKey: key("ret") }), "not_found");
    await as("viewer");
    denied(await returns.createReturnRequestAction({ orderId: o.orderId, reason: "viewer", items: [{ orderItemId: o.itemId, quantity: "1" }], idempotencyKey: key("ret") }), "forbidden");

    await as("warehouse");
    assert.deepEqual((await rq.listReturnableLines(o.orderId)).map((l) => [l.orderItemId, Number(l.returnableQty)]), [[o.itemId, 4]]);
    const g = await graded(o, "1", "1");
    assert.equal(await boxStock(), "57/0/1");
    const seen = await rq.getReturnRequestDetail(g.returnRequestId);
    assert.ok(seen);
    assert.equal(seen.money, null);
    const rest = { ...seen, money: undefined };
    noMoney([rest, (await rq.listReturnRequests({ orderId: o.orderId })).rows]);
    const refund = { ...g, resolution: "refund" as const, method: "upi" as const, reference: `UTR${RUN}`, amount: "100", idempotencyKey: key("res") };
    denied(await returns.resolveReturnRequestAction(refund), "forbidden");
    denied(await returns.recordOrderRefundAction({ invoiceId, method: "cash", idempotencyKey: key("ref") }), "forbidden");
    await assert.rejects(rq.listMarketplaceClaims(), /returns\.view_claims/);

    await as("ops");
    const quote = (await rq.getReturnRequestDetail(g.returnRequestId))?.money?.quote;
    assert.ok(quote);
    assert.equal(Number(quote.refundDue), Number(before.total) / 2);
    const noRef = await returns.resolveReturnRequestAction({ ...refund, reference: null });
    assert.ok(!noRef.ok && noRef.fieldErrors?.reference, "UPI needs its reference");
    denied(await returns.resolveReturnRequestAction({ ...refund, amount: "100000", idempotencyKey: key("res") }), "payment_mismatch", "refund_exceeds_due");
    // A double click pays once.
    const both = await Promise.all([returns.resolveReturnRequestAction(refund), returns.resolveReturnRequestAction(refund)]);
    const done = both.map((r) => ok(r));
    assert.deepEqual(done.map((r) => r.replayed).sort(), [false, true]);
    assert.equal(done[0].refund?.refundId, done[1].refund?.refundId);
    assert.equal(Number(done[0].refund?.stillOwed), Number(before.total) / 2 - 100);
    const second = { returnRequestId: g.returnRequestId, method: "bank_transfer" as const, reference: `NEFT${RUN}`, idempotencyKey: key("ref") };
    assert.equal(Number(ok(await returns.recordOrderRefundAction(second)).stillOwed), 0);
    assert.equal(ok(await returns.recordOrderRefundAction(second)).replayed, true);
    denied(await returns.recordOrderRefundAction({ invoiceId, method: "card", reference: "AUTH99", amount: "1", idempotencyKey: key("ref") }), "payment_mismatch", "nothing_to_refund");
    const after = await invoiceRow(invoiceId);
    assert.deepEqual([Number(after.credited), Number(after.refunded), Number(after.balance)], [Number(before.total) / 2, Number(before.total) / 2, 0]);
    assert.deepEqual((await rq.listInvoiceRefunds(invoiceId)).map((r) => r.method).sort(), ["bank_transfer", "upi"]);
    assert.equal((await audits("return.resolved", g.returnRequestId)).length, 1);
    assert.equal((await audits("order.refund_recorded", done[0].refund!.refundId)).length, 1);
    const [received] = await audits("return.received", g.returnRequestId);
    assert.doesNotMatch(received.text, /"(price|cost|amount|currency)/);
  });

  it("two people ask back the last units: one return", async () => {
    await as("ops");
    const o = await sell("1");
    await ship(o.orderId);
    const ask = () => returns.createReturnRequestAction({ orderId: o.orderId, reason: "race", items: [{ orderItemId: o.itemId, quantity: "1" }], idempotencyKey: key("ret") });
    const both = await Promise.all([ask(), ask()]);
    assert.equal(both.filter((r) => r.ok).length, 1);
    denied(both.find((r) => !r.ok)!, "return_exceeds");
  });

  it("return -> exchange: a free replacement order that holds stock", async () => {
    await as("ops");
    const o = await sell("2");
    await ship(o.orderId);
    const stock = (await boxStock()).split("/").map(Number);
    const g = await graded(o, "2", "0");
    const swap = { ...g, resolution: "exchange" as const, idempotencyKey: key("res") };
    denied(await returns.resolveReturnRequestAction({ ...swap, lines: [{ productId: box, quantity: "3" }], idempotencyKey: key("res") }), "return_state", "exchange_exceeds_return");
    const r = ok(await returns.resolveReturnRequestAction(swap));
    assert.equal(r.status, "resolved");
    const [n] = await owner<{ status: string; total: string; payment_status: string }[]>`select status, grand_total::float::text as total, payment_status from public.orders where id = ${r.replacementOrderId!}`;
    assert.deepEqual({ ...n }, { status: "confirmed", total: "0", payment_status: "paid" });
    assert.equal(await boxStock(), [stock[0], stock[1] + 2, stock[2]].join("/"));
    assert.equal(ok(await returns.resolveReturnRequestAction(swap)).replacementOrderId, r.replacementOrderId, "a retry sends nothing twice");
  });

  it("marketplace claim: number, steps in order, reimbursed closes the return", async () => {
    await as("ops");
    const fd = new FormData();
    fd.set("file", new File([`Order Id,SKU,Quantity,Selling Price Per Item,State\nCL${RUN},RBOX-${RUN},2,118,Maharashtra`], "orders.csv", { type: "text/csv" }));
    for (const [k, v] of Object.entries({ preset: "flipkart", warehouseId: wh, confirmOnImport: "true", idempotencyKey: key("fk") })) fd.set(k, v);
    ok(await imports.commitOrderImportAction(fd));
    const [o] = await owner<{ id: string; item: string }[]>`select o.id, i.id as item from public.orders o join public.order_items i on i.order_id = o.id where o.external_order_id = ${"CL" + RUN}`;
    await ship(o.id);
    await as("warehouse");
    const g = await graded({ orderId: o.id, itemId: o.item }, "0", "2");
    await as("ops");
    denied(await returns.resolveReturnRequestAction({ ...g, resolution: "marketplace_claim", claimedAmount: "9999", idempotencyKey: key("res") }), "invalid_input");
    const r = ok(await returns.resolveReturnRequestAction({ ...g, resolution: "marketplace_claim", claimedAmount: "200", idempotencyKey: key("res") }));
    assert.deepEqual([r.status, r.claimStatus], ["approved", "draft"]);
    const claim = async () => {
      const c = (await rq.getReturnRequestDetail(g.returnRequestId))?.money?.claim;
      assert.ok(c);
      return { claimId: c.id, expectedUpdatedAt: c.updatedAt, idempotencyKey: key("claim") };
    };
    denied(await returns.updateMarketplaceClaimAction({ ...(await claim()), status: "submitted" }), "claim_state", "claim_reference_required");
    denied(await returns.updateMarketplaceClaimAction({ ...(await claim()), status: "approved" }), "claim_state", "claim_transition");
    ok(await returns.updateMarketplaceClaimAction({ ...(await claim()), status: "submitted", claimReference: `SPF-${RUN}` }));
    ok(await returns.updateMarketplaceClaimAction({ ...(await claim()), status: "under_review" }));
    const stale = await claim();
    ok(await returns.updateMarketplaceClaimAction({ ...stale, status: "approved" }));
    denied(await returns.updateMarketplaceClaimAction({ ...stale, status: "rejected", idempotencyKey: key("claim") }), "stale");
    ok(await returns.updateMarketplaceClaimAction({ ...(await claim()), status: "reimbursed", reimbursedAmount: "180" }));
    assert.equal((await rq.getReturnRequestDetail(g.returnRequestId))?.status, "resolved");
    await as("viewer");
    const listed = (await rq.listMarketplaceClaims({ q: `SPF-${RUN}` })).rows;
    assert.deepEqual(listed.map((c) => [c.status, Number(c.reimbursedAmount)]), [["reimbursed", 180]]);
    assert.equal((await audits("marketplace_claim.updated", listed[0].id)).length, 4);
  });
});

describe("Stage 4: supplier returns", { concurrency: false }, () => {
  it("debit note: stock out, payables down, PDF for managers only", async () => {
    await as("ops");
    const { supplierId } = ok(await procurement.saveSupplierAction({ name: `Box Mill ${RUN}`, currency: "INR" }));
    const { purchaseOrderId } = ok(await procurement.savePurchaseOrderAction({
      idempotencyKey: key("po"), supplierId, warehouseId: wh, currency: "INR", lines: [{ productId: box, quantity: "10", unitPrice: "40", taxRate: "18" }],
    }));
    const po = await pq.getPurchaseOrder(purchaseOrderId);
    assert.ok(po);
    ok(await procurement.transitionPurchaseOrderAction({ purchaseOrderId, action: "send", expectedUpdatedAt: po.updatedAt }));
    const [line] = await owner<{ id: string }[]>`select id from public.purchase_order_items where purchase_order_id = ${purchaseOrderId}`;
    ok(await procurement.receivePurchaseOrderAction({ purchaseOrderId, idempotencyKey: key("rcv"), lines: [{ itemId: line.id, quantity: "10" }] }));
    const payables = () => pq.getPayablesReport({ q: `Box Mill ${RUN}` });
    assert.equal(Number((await payables()).page.rows[0].balanceDue), 472);
    const stock = (await boxStock()).split("/").map(Number);

    const draft = {
      supplierId, purchaseOrderId, warehouseId: wh, reason: "damaged" as const, idempotencyKey: key("sr"),
      lines: [{ productId: box, sourceBucket: "available" as const, quantity: "4", unitCost: "40", taxRate: "18" }],
    };
    denied(await debit.createSupplierReturnAction({ ...draft, lines: [{ ...draft.lines[0], quantity: "11" }], idempotencyKey: key("sr") }), "supplier_return_state", "exceeds_received");
    const { supplierReturnId } = ok(await debit.createSupplierReturnAction(draft));
    const detail = await sr.getSupplierReturnDetail(supplierReturnId);
    assert.ok(detail);
    assert.deepEqual([detail.status, detail.debitNoteNumber, Number(detail.grandTotal)], ["draft", null, 188.8]);
    assert.equal((await openDebitNote(supplierReturnId)).status, 409, "a draft has no document");
    const issue = { supplierReturnId, expectedUpdatedAt: detail.updatedAt, idempotencyKey: key("iss") };
    const both = (await Promise.all([debit.issueSupplierReturnAction(issue), debit.issueSupplierReturnAction(issue)])).map((r) => ok(r));
    assert.deepEqual(both.map((r) => r.replayed).sort(), [false, true]);
    const note = both[0].debitNoteNumber;
    assert.match(note, /^DN-\d{6}$/);
    assert.equal(await boxStock(), [stock[0] - 4, stock[1], stock[2]].join("/"));
    const ap = await payables();
    assert.deepEqual([Number(ap.page.rows[0].balanceDue), Number((await pq.getPurchaseOrder(purchaseOrderId))?.amountDebited)], [283.2, 188.8]);
    denied(await debit.cancelSupplierReturnAction({ supplierReturnId, expectedUpdatedAt: (await sr.getSupplierReturnDetail(supplierReturnId))!.updatedAt }), "supplier_return_state", "not_draft");

    const pdf = await pdfText(await openDebitNote(supplierReturnId));
    assert.ok(pdf.includes(note) && pdf.includes(`Box Mill ${RUN}`) && pdf.includes("188.80"));
    const opened = await audits("document.opened", supplierReturnId);
    assert.deepEqual(opened.map((a) => [a.metadata.document_type, a.metadata.reference]), [["debit_note", note]]);
    assert.equal((await openDebitNote("nope")).status, 400);
    assert.equal((await openDebitNote(randomUUID())).status, 404);
    for (const who of ["warehouse", "sales", "viewer"]) {
      await as(who);
      assert.equal((await openDebitNote(supplierReturnId)).status, 403, who);
      denied(await debit.createSupplierReturnAction({ ...draft, idempotencyKey: key("sr") }), "forbidden");
      denied(await debit.issueSupplierReturnAction(issue), "forbidden");
      denied(await debit.cancelSupplierReturnAction({ supplierReturnId, expectedUpdatedAt: detail.updatedAt }), "forbidden");
      await assert.rejects(sr.listSupplierReturns(), /procurement\.view/, who);
      await assert.rejects(sr.getSupplierReturnDetail(supplierReturnId), /procurement\.view/, who);
    }
    assert.equal((await audits("document.opened", supplierReturnId)).length, 1, "refused opens are not logged as opened");

    // Paid in full, then more goods go back: the supplier owes it.
    await as("ops");
    ok(await procurement.recordSupplierPaymentAction({ purchaseOrderId, amount: "283.20", method: "upi", paidAt: today, idempotencyKey: key("sp") }));
    const late = ok(await debit.createSupplierReturnAction({ ...draft, lines: [{ ...draft.lines[0], quantity: "1" }], idempotencyKey: key("sr") }));
    const lateDetail = await sr.getSupplierReturnDetail(late.supplierReturnId);
    const credit = ok(await debit.issueSupplierReturnAction({ supplierReturnId: late.supplierReturnId, expectedUpdatedAt: lateDetail!.updatedAt, idempotencyKey: key("iss") }));
    assert.deepEqual([Number(credit.appliedAmount), Number(credit.creditAmount)], [0, 47.2]);
    assert.deepEqual((await payables()).supplierCredits.filter((c) => c.supplierId === supplierId).map((c) => Number(c.credit)), [47.2]);
  });
});

describe("Stage 4: UPI and reminders", { concurrency: false }, () => {
  const QR = "Scan to pay by UPI";
  let invoiceId: string;

  it("UPI ID is set by the tenant admin; the QR is on unpaid INR invoices only", async () => {
    await as("admin");
    const save = async (upi: { upiId?: string | null; upiPayeeName?: string | null }) => {
      const p = await getBusinessProfile();
      return settings.updateBusinessProfileAction({
        expectedUpdatedAt: p.updatedAt, expectedTaxProfileUpdatedAt: p.taxProfile?.updatedAt ?? null, name: p.name, legalName: p.legalName, supportEmail: p.supportEmail,
        supportPhone: p.supportPhone, address: p.address, timezone: p.timezone ?? "Asia/Kolkata", weightUnit: p.weightUnit, dimensionUnit: p.dimensionUnit,
        invoiceFooter: p.invoiceFooter, baseCurrency: "INR", tax: { taxId: p.taxProfile?.taxId ?? null, homeRegion: p.taxProfile?.homeRegion ?? null, eori: null }, ...upi,
      } as Parameters<typeof settings.updateBusinessProfileAction>[0]);
    };
    ok(await save({ upiId: "", upiPayeeName: "" }));
    await as("ops");
    const o = await sell("1");
    invoiceId = await bill(o.orderId, false);
    assert.ok(!(await openInvoice(invoiceId)).includes(QR), "no UPI ID, no code");
    denied(await save({ upiId: "shop@okaxis" }), "forbidden");
    await as("admin");
    const bad = await save({ upiId: "not a upi id" });
    assert.ok(!bad.ok && bad.fieldErrors?.upiId, JSON.stringify(bad));
    ok(await save({ upiId: "founder.shop@okaxis", upiPayeeName: "Founder & Sons" }));
    ok(await save({}));
    assert.equal((await getBusinessProfile()).upiId, "founder.shop@okaxis", "a form without the field leaves it alone");

    await as("ops");
    const unpaid = await openInvoice(invoiceId);
    assert.ok(unpaid.includes(QR) && unpaid.includes("founder.shop@okaxis") && unpaid.includes(`INR ${Number((await invoiceRow(invoiceId)).balance).toFixed(2)}`));
    const paid = await bill((await sell("1")).orderId, true);
    assert.ok(!(await openInvoice(paid)).includes(QR), "paid");
    ok(await invoices.createExchangeRateAction({ baseCurrency: "USD", quoteCurrency: "INR", rate: "90" }));
    const usd = await bill((await sell("1", { currency: "USD", placeOfSupply: null, billingAddress: { countryCode: "US" }, shippingAddress: { countryCode: "US" } })).orderId, false);
    assert.ok(!(await openInvoice(usd)).includes(QR), "USD");
  });

  it("reminder by hand: once in three days by e-mail, any time as a WhatsApp link", async () => {
    await as("ops");
    denied(await reminders.sendOverduePaymentReminderAction(invoiceId, "email", key("rem")), "reminder_unavailable", "not_overdue");
    await owner`update public.invoices set due_date = ${today}::date - 9 where id = ${invoiceId}`;
    const { number } = await invoiceRow(invoiceId);
    const listed = async () => (await listOverdueInvoicesForReminder({ q: number })).rows;
    assert.deepEqual((await listed()).map((r) => [r.daysOverdue, r.nextEmailAt, r.emailsSent]), [[9, null, 0]]);
    const k = key("rem");
    const both = await Promise.all([1, 2].map(() => reminders.sendOverduePaymentReminderAction(invoiceId, "email", k)));
    both.forEach((r) => assert.equal(ok(r).status, "stubbed", "live e-mail is off here"));
    denied(await reminders.sendOverduePaymentReminderAction(invoiceId, "email", key("rem")), "reminder_cooldown");
    assert.equal((await audits("invoice.payment_reminder", invoiceId)).length, 1);
    const [r] = await listed();
    assert.ok(r.nextEmailAt && r.emailsSent === 1);
    const link = ok(await reminders.sendOverduePaymentReminderAction(invoiceId, "whatsapp_link", key("rem")));
    assert.ok(link.channel === "whatsapp_link" && link.url.startsWith("https://wa.me/919876543210?text=") && link.text.includes(number));
    const logged = JSON.stringify([await audits("invoice.payment_reminder", invoiceId), await owner`select * from public.invoice_payment_reminders where invoice_id = ${invoiceId}`]);
    assert.doesNotMatch(logged, /buyer@example\.test|98765/, "no address or number is stored with the reminder");
    for (const who of ["warehouse", "viewer"]) {
      await as(who);
      denied(await reminders.sendOverduePaymentReminderAction(invoiceId, "email", key("rem")), "forbidden");
      await assert.rejects(listOverdueInvoicesForReminder(), /invoices\.remind/, who);
    }
  });

  it("the worker reminds opted-in workspaces only, once per cooldown", async () => {
    await as("ops");
    const other = await bill((await sell("1")).orderId, false);
    await owner`update public.invoices set due_date = ${today}::date - 80 where id = ${other}`;
    await owner`update public.notification_settings set quiet_hours_enabled = false, payment_reminders_enabled = false where tenant_id = ${TENANT_ONE}`;
    const run = () => runNotificationWorker({ tenantId: null, sandboxOnly: false, scanDue: true, limit: 1 });
    const count = async () => (await owner<{ n: number }[]>`select count(*)::int as n from public.invoice_payment_reminders where invoice_id = ${other}`)[0].n;
    await run();
    assert.equal(await count(), 0, "off until the workspace turns it on");
    const stamp = async () => (await owner<{ t: string | null }[]>`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t from public.notification_settings where tenant_id = ${TENANT_ONE}`)[0]?.t ?? null;
    await as("warehouse");
    denied(await notify.updatePaymentReminderSettingsAction({ enabled: true, expectedUpdatedAt: await stamp() }), "forbidden");
    await as("admin");
    ok(await notify.updatePaymentReminderSettingsAction({ enabled: true, expectedUpdatedAt: await stamp() }));
    const first = await run();
    assert.ok(first.reminders >= 1, JSON.stringify(first));
    await Promise.all([run(), run()]);
    assert.equal(await count(), 1);
    const [a] = await audits("invoice.payment_reminder", other);
    assert.deepEqual([a.actor_type, a.metadata.delivery], ["system", "stubbed"]);
    ok(await notify.updatePaymentReminderSettingsAction({ enabled: false, expectedUpdatedAt: await stamp() }));
  });
});
