/**
 * Integration: Phase 5A orders, POS, B2B billing, marketplace ingestion, exports and RBAC against
 * the local stack with real Supabase sessions and real `withTenant()` transactions. Only Next's
 * request plumbing is stubbed; the sandbox worker runs in-process.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import { sql } from "drizzle-orm";
import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.11" }),
  },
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

const { withVerifiedTenant, getClient } = await import("@/lib/db/pool");
const { getServerSessionContext } = await import("@/lib/auth/server");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const pos = await import("@/app/(dashboard)/pos/actions");
const invoices = await import("@/app/(dashboard)/invoices/actions");
const b2b = await import("@/app/(dashboard)/b2b/actions");
const catalogQueries = await import("@/lib/catalog/queries");
const marketplace = await import("@/lib/marketplace/queries");
const orderQueries = await import("@/lib/orders/queries");
const csvRoute = await import("@/app/(dashboard)/invoices/export/route");
const zipRoute = await import("@/app/(dashboard)/invoices/export/zip/route");
const creditPdfRoute = await import("@/app/(dashboard)/invoices/credit-notes/[creditNoteId]/pdf/route");
const orderDocumentRoute = await import("@/app/(dashboard)/orders/[orderId]/documents/[kind]/route");
const pdfRoute = await import("@/app/(dashboard)/invoices/[invoiceId]/pdf/route");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

let creds: Map<string, { email: string; password: string }>;
const jars = new Map<string, typeof requestState.jar>();

async function as(key: string): Promise<void> {
  let jar = jars.get(key);
  if (!jar) {
    const c = creds.get(key);
    assert.ok(c, `dev user ${key}`);
    jar = await signInJar(c.email, c.password);
    jars.set(key, jar);
  }
  requestState.jar = jar;
}

async function inTenant<T>(fn: Parameters<typeof withVerifiedTenant<T>>[2]): Promise<T> {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, TENANT_ONE, fn);
}

const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it-5a-${label}-${randomUUID()}`;
const today = new Date().toISOString().slice(0, 10);
const range = `from=${new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}`;
const COST = "123.45";

function ok<T>(res: { ok: true; data: T } | { ok: false; error: string }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return (res as { ok: true; data: T }).data;
}
function denied(res: { ok: boolean; error?: string }, error: string): void {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, error, JSON.stringify(res));
}

let wh: string;
let connectionId: string;
let registerId: string;
let product: { id: string; sku: string };
let listingId: string;

async function createProduct(label: string): Promise<{ id: string; sku: string }> {
  const sku = `O5-${RUN}-${label}`;
  const res = await catalog.createProductAction({
    sku,
    name: `Orders ${label}`,
    brand: "Acme",
    hsnSac: "6109",
    sellingPrice: "399",
    mrp: "499",
    costPrice: COST,
  });
  return { id: ok(res).productId, sku };
}

async function receive(productId: string, quantity: string): Promise<void> {
  ok(
    await inventory.adjustStockAction({
      warehouseId: wh,
      productId,
      bucket: "available",
      movementType: "receipt",
      quantityDelta: quantity,
      idempotencyKey: key("stk"),
    })
  );
}

async function balances(productId: string): Promise<{ available: number; reserved: number; sales: number }> {
  const rows = await inTenant((tx) =>
    tx.execute<{ available: string; reserved: string; sales: number }>(sql`
      select b.available::text as available, b.reserved::text as reserved,
        (select count(*)::int from public.stock_ledger l where l.product_id = b.product_id and l.movement_type = 'sale') as sales
      from public.stock_balances b where b.product_id = ${productId}::uuid and b.warehouse_id = ${wh}::uuid
    `)
  );
  return { available: Number(rows[0]!.available), reserved: Number(rows[0]!.reserved), sales: rows[0]!.sales };
}

async function runSandbox() {
  return ok(await integrations.runSandboxSyncAction());
}

async function lastPushed(): Promise<number | null> {
  return (await marketplace.getChannelListing(listingId))?.lastPushedQty ?? null;
}

function manualOrder(overrides: Record<string, unknown> = {}) {
  return {
    channel: "manual" as const,
    warehouseId: wh,
    b2bAccountId: null,
    customer: { name: "Walk In", phone: null, email: null, taxId: null },
    billingAddress: {},
    shippingAddress: {},
    slaDueAt: null,
    taxProfileId: null,
    placeOfSupply: "27",
    notes: null,
    confirm: true,
    lines: [{ productId: product.id, quantity: "2", description: null, hsnSac: null, taxCode: null }],
    idempotencyKey: key("ord"),
    ...overrides,
  };
}

function sale(payments: { method: "cash" | "upi" | "card"; amount: string; tendered?: string }[], quantity = "1") {
  return {
    registerId,
    lines: [{ productId: product.id, quantity, description: null, hsnSac: null, taxCode: null }],
    payments: payments.map((p) => ({ ...p, reference: null })),
    customer: { name: null, phone: null, email: null, taxId: null },
    placeOfSupply: null,
    notes: null,
    idempotencyKey: key("pos"),
  };
}

const orderDetail = async (id: string) => {
  const detail = await orderQueries.getOrder(id);
  assert.ok(detail);
  return detail;
};

describe("phase 5A orders, POS, billing and exports (real sessions, real DB)", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    wh = (await catalogQueries.listWarehouses())[0]!.id;

    const existing = (await marketplace.listChannelConnections()).find((c) => c.connectorId === "amazon_in" && c.mode === "sandbox");
    if (existing) {
      connectionId = existing.id;
      ok(await integrations.updateChannelConnectionAction({ connectionId, bufferStock: 0, maxListingQty: null, stockWarehouseIds: [wh] }));
    } else {
      connectionId = ok(
        await integrations.createChannelConnectionAction({ connectorId: "amazon_in", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] })
      ).connectionId;
    }

    product = await createProduct("MAIN");
    await receive(product.id, "50");
    listingId = ok(
      await integrations.saveListingDraftAction({
        connectionId,
        productId: product.id,
        externalSku: product.sku,
        title: "Orders Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    ).listingId;
    ok(await integrations.publishListingAction({ listingId, idempotencyKey: key("pub") }));
    await runSandbox();
    await runSandbox();

    registerId = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `IT-${RUN}`, name: "Integration till" })).registerId;
    ok(await pos.openPosSessionAction({ registerId, openingFloat: "500", idempotencyKey: key("open") }));
  });
  after(async () => {
    await getClient().end({ timeout: 5 });
  });

  it("manual order reserves, ships once as a sale, queues the marketplace push and replays safely", async () => {
    await as("admin");
    const before = await balances(product.id);
    const input = manualOrder();
    const created = ok(await orders.createOrderAction(input));
    const replay = ok(await orders.createOrderAction(input));
    assert.equal(replay.replayed, true);
    assert.equal(replay.orderId, created.orderId);
    let now = await balances(product.id);
    assert.equal(now.available, before.available - 2);
    assert.equal(now.reserved, before.reserved + 2);
    await runSandbox();
    assert.equal(await lastPushed(), now.available);

    const detail = await orderDetail(created.orderId);
    const ship = {
      orderId: created.orderId,
      toStatus: "shipped" as const,
      expectedUpdatedAt: detail.updatedAt,
      reason: null,
      returnCondition: null,
      carrier: null,
      trackingNumber: null,
      idempotencyKey: key("ship"),
    };
    ok(await orders.transitionOrderAction(ship));
    assert.equal(ok(await orders.transitionOrderAction(ship)).replayed, true);
    now = await balances(product.id);
    assert.equal(now.reserved, before.reserved);
    assert.equal(now.available, before.available - 2);
    assert.equal(now.sales, before.sales + 1);
  });

  it("POS split payment deducts once; replay is a no-op; a reused key with other data conflicts", async () => {
    await as("admin");
    const before = await balances(product.id);
    const input = sale([
      { method: "upi", amount: "199" },
      { method: "cash", amount: "200", tendered: "500" },
    ]);
    const first = ok(await pos.posCheckoutAction(input));
    assert.equal(Number(first.grandTotal), 399);
    assert.equal(Number(first.changeDue), 300);
    const again = ok(await pos.posCheckoutAction(input));
    assert.equal(again.replayed, true);
    assert.equal(again.invoiceNumber, first.invoiceNumber);
    let now = await balances(product.id);
    assert.equal(now.available, before.available - 1);
    assert.equal(now.sales, before.sales + 1);
    denied(await pos.posCheckoutAction({ ...input, payments: [{ method: "upi", amount: "399", reference: null }] }), "idempotency_conflict");
    denied(await pos.posCheckoutAction(sale([{ method: "cash", amount: "398" }])), "payment_mismatch");
    await runSandbox();
    now = await balances(product.id);
    assert.equal(await lastPushed(), now.available);
  });

  it("a retried POS sale is answered after the till closed; a cash refund lands in the open session and the PDFs are logged", async () => {
    await as("admin");
    const till = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `RF-${RUN}`, name: "Refund till" })).registerId;
    const open = (label: string) => pos.openPosSessionAction({ registerId: till, openingFloat: "500", idempotencyKey: key(label) });
    const close = async (countedCash: string) => {
      const session = (await orderQueries.listPosRegisters()).find((r) => r.id === till)!.openSession!;
      ok(await pos.closePosSessionAction({ sessionId: session.id, countedCash, notes: null, idempotencyKey: key("close") }));
      const rows = await inTenant((tx) => tx.execute<{ expected: string }>(sql`select expected_cash::text as expected from public.pos_sessions where id = ${session.id}::uuid`));
      return Number(rows[0]!.expected);
    };
    ok(await open("rf-open"));
    const input = { ...sale([{ method: "cash", amount: "798" }], "2"), registerId: till };
    const bill = ok(await pos.posCheckoutAction(input));
    assert.equal(await close("1298"), 1298);

    const retry = ok(await pos.posCheckoutAction(input));
    assert.equal(retry.replayed, true);
    assert.deepEqual([retry.invoiceId, retry.invoiceNumber, Number(retry.grandTotal)], [bill.invoiceId, bill.invoiceNumber, 798]);
    denied(await pos.posCheckoutAction({ ...input, notes: "changed" }), "idempotency_conflict");
    denied(await pos.posCheckoutAction({ ...input, idempotencyKey: key("late") }), "pos_session");

    const invoice = (await orderQueries.getInvoice(bill.invoiceId))!;
    assert.equal(invoice.posRegisterId, till);
    const credit = (quantity: string, refundRegisterId: string | null) =>
      invoices.issueCreditNoteAction({
        invoiceId: bill.invoiceId, lines: [{ invoiceItemId: invoice.items[0]!.id, quantity }], reason: "returned at the counter",
        restockCondition: "resellable", refundRegisterId, idempotencyKey: key("rf-cn"),
      });
    denied(await credit("1", till), "pos_session");
    ok(await open("rf-open2"));
    assert.ok((await orderQueries.listCashRefundRegisters()).some((r) => r.id === till && r.currency === "INR"));
    const note = ok(await credit("1", till));
    assert.equal(Number(note.refundAmount), 399);
    const settled = (await orderQueries.getInvoice(bill.invoiceId))!;
    assert.deepEqual(
      [settled.status, Number(settled.amountCredited), Number(settled.amountRefunded), Number(settled.balanceDue)],
      ["paid", 399, 399, 0]
    );
    assert.equal(Number(settled.owedToBuyer), 0);
    assert.equal(await close("101"), 101, "the refund left the drawer: 500 - 399");

    const logged = () =>
      inTenant((tx) => tx.execute<{ document: string }>(sql`
        select metadata->>'document' as document from public.audit_logs
        where action = 'invoice.pdf_downloaded' and entity_id = ${bill.invoiceId} order by created_at`)).then((r) => r.map((x) => x.document));
    const pdf = await pdfRoute.GET(new Request("http://local/pdf"), { params: Promise.resolve({ invoiceId: bill.invoiceId }) });
    assert.equal(pdf.status, 200);
    const notePdf = await creditPdfRoute.GET(new Request("http://local/pdf"), { params: Promise.resolve({ creditNoteId: note.creditNoteId }) });
    assert.equal(notePdf.status, 200);
    assert.equal((await pdfRoute.GET(new Request("http://local/pdf"), { params: Promise.resolve({ invoiceId: randomUUID() }) })).status, 404);
    assert.deepEqual(await logged(), ["invoice", "credit_note"]);

    const orderId = (await inTenant((tx) => tx.execute<{ order_id: string }>(sql`select order_id from public.invoices where id = ${bill.invoiceId}::uuid`)))[0]!.order_id;
    for (const [kind, status] of [["picklist", 200], ["packing_slip", 200], ["nothing", 400]] as const) {
      const res = await orderDocumentRoute.GET(new Request("http://local/doc"), { params: Promise.resolve({ orderId, kind }) });
      assert.equal(res.status, status, kind);
      if (status === 200) assert.equal(res.headers.get("cache-control"), "no-store");
    }
    const opened = await inTenant((tx) => tx.execute<{ type: string; entity_type: string }>(sql`
      select metadata->>'document_type' as type, entity_type from public.audit_logs where action = 'document.opened' and entity_id = ${orderId} order by created_at`));
    assert.deepEqual([...opened].map((r) => [r.entity_type, r.type]), [["order", "picklist"], ["order", "packing_slip"]]);
  });

  it("concurrent POS checkouts get unique consecutive numbers and never oversell", async () => {
    await as("admin");
    const scarce = await createProduct("SCARCE");
    await receive(scarce.id, "3");
    await Promise.all(Array.from({ length: 6 }, () => inTenant((tx) => tx.execute(sql`select 1`))));
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        pos.posCheckoutAction({
          ...sale([{ method: "cash", amount: "399" }]),
          lines: [{ productId: scarce.id, quantity: "1", description: null, hsnSac: null, taxCode: null }],
        })
      )
    );
    const numbers = results.flatMap((r) => (r.ok ? [r.data.invoiceNumber] : []));
    assert.equal(numbers.length, 3, JSON.stringify(results));
    assert.deepEqual(results.filter((r) => !r.ok).map((r) => (r.ok ? "" : r.error)), ["insufficient_stock", "insufficient_stock"]);
    const sequence = numbers.map((n) => Number(n.match(/(\d+)$/)![1])).sort((a, b) => a - b);
    assert.deepEqual(sequence, [sequence[0]!, sequence[0]! + 1, sequence[0]! + 2], "failed sales must not burn numbers");
    assert.equal((await balances(scarce.id)).available, 0);
  });

  it("B2B: credit warning, proforma, challan, tax invoice, partial payment, credit note", async () => {
    await as("admin");
    const accountId = ok(
      await b2b.createB2bAccountAction({
        name: `IT Wholesale ${RUN}`,
        billingAddress: {},
        shippingAddress: {},
        placeOfSupply: "27",
        countryCode: "IN",
        creditLimit: "500",
        creditTerms: "net_30",
      })
    ).accountId;
    const before = await balances(product.id);
    const order = ok(
      await orders.createOrderAction(
        manualOrder({ channel: "b2b_wholesale", b2bAccountId: accountId, paymentType: "credit" })
      )
    );
    const issue = (documentType: "proforma" | "delivery_challan" | "tax_invoice", overrideCredit = false) =>
      invoices.issueInvoiceAction({ orderId: order.orderId, documentType, dueDate: null, overrideCredit, notes: null, idempotencyKey: key(documentType) });

    ok(await issue("proforma"));
    assert.equal((await balances(product.id)).sales, before.sales, "a proforma moves no goods");
    denied(await issue("delivery_challan"), "credit_limit");
    assert.equal((await balances(product.id)).sales, before.sales);
    ok(await issue("delivery_challan", true));
    const taxInvoice = ok(await issue("tax_invoice", true));
    assert.equal(taxInvoice.creditOverridden, true);
    assert.equal((await balances(product.id)).sales, before.sales + 1, "challan + invoice deduct once");

    ok(await invoices.recordPaymentAction({ invoiceId: taxInvoice.invoiceId, method: "bank_transfer", amount: "300", reference: "NEFT-1", idempotencyKey: key("pay") }));
    let invoice = await orderQueries.getInvoice(taxInvoice.invoiceId);
    assert.equal(invoice?.status, "partially_paid");
    assert.equal(Number(invoice?.balanceDue), 498);
    const account = (await orderQueries.listB2bAccounts()).find((a) => a.id === accountId);
    assert.equal(account?.creditWarning, true);

    const creditLines = [{ invoiceItemId: invoice!.items[0]!.id, quantity: "1" }];
    denied(
      await invoices.issueCreditNoteAction({ invoiceId: taxInvoice.invoiceId, lines: creditLines, reason: "damaged in transit", restockCondition: "resellable", idempotencyKey: key("cn-early") }),
      "document_state"
    );
    const note = ok(
      await invoices.issueCreditNoteAction({ invoiceId: taxInvoice.invoiceId, lines: creditLines, reason: "price adjustment", restockCondition: null, idempotencyKey: key("cn") })
    );
    assert.equal(Number(note.amount), 399);
    invoice = await orderQueries.getInvoice(taxInvoice.invoiceId);
    assert.equal(Number(invoice?.balanceDue), 99);
    ok(await invoices.issueCreditNoteAction({ invoiceId: taxInvoice.invoiceId, lines: creditLines, reason: "second piece", restockCondition: null, idempotencyKey: key("cn2") }));
    invoice = await orderQueries.getInvoice(taxInvoice.invoiceId);
    assert.deepEqual([Number(invoice?.balanceDue), Number(invoice?.owedToBuyer)], [0, 300], "an overpaid buyer is visible, not hidden behind a zero balance");

    denied(await invoices.setDocumentSeriesAction({ seriesKey: "proforma", prefix: "INV-", padding: 5 }), "duplicate");
  });

  it("sandbox marketplace order and invoice ingestion, signed URL, and audited exports", async () => {
    await as("admin");
    // A connection of its own: the shared one carries mappings that simulate marketplace outages.
    const feed =
      (await marketplace.listChannelConnections()).find((c) => c.connectorId === "flipkart" && c.mode === "sandbox")?.id ??
      ok(await integrations.createChannelConnectionAction({ connectorId: "flipkart", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] })).connectionId;
    ok(await orders.fetchChannelOrdersAction({ connectionId: feed, jobType: "order_fetch", idempotencyKey: key("fetch") }));
    await runSandbox();
    await runSandbox();
    const found = await inTenant((tx) =>
      tx.execute<{ id: string }>(sql`
        select id from public.orders where source = 'marketplace' and channel_connection_id = ${feed}::uuid
          and status <> 'cancelled' and deleted_at is null order by created_at desc limit 1`)
    );
    assert.ok(found[0], "sandbox orders were ingested");
    ok(await orders.queueOrderSyncJobAction({ jobType: "invoice_fetch", orderId: found[0]!.id, idempotencyKey: key("inv-fetch") }));
    await runSandbox();
    await runSandbox();
    const stored = await inTenant((tx) =>
      tx.execute<{ id: string; pdf_storage_path: string | null }>(sql`
        select id, pdf_storage_path from public.invoices where order_id = ${found[0]!.id}::uuid and source = 'marketplace'`)
    );
    assert.ok(stored[0]?.pdf_storage_path?.startsWith(`${TENANT_ONE}/`), "PDF stored under the tenant prefix");
    const redirect = await pdfRoute.GET(new Request(`http://local/invoices/${stored[0]!.id}/pdf`), { params: Promise.resolve({ invoiceId: stored[0]!.id }) });
    assert.equal(redirect.status, 302);
    const signed = redirect.headers.get("location")!;
    assert.match(signed, /token=/);
    assert.equal((await fetch(signed)).status, 200);

    // A hostile buyer name must not become a spreadsheet formula.
    const hostile = ok(await orders.createOrderAction(manualOrder({ customer: { name: "=HYPERLINK(1)", phone: null, email: null, taxId: null } })));
    ok(await invoices.issueInvoiceAction({ orderId: hostile.orderId, documentType: "tax_invoice", dueDate: today, overrideCredit: false, notes: null, idempotencyKey: key("hostile") }));

    const count = () =>
      inTenant(async (tx) => {
        const rows = await tx.execute<{ csv: number; zip: number }>(sql`
          select count(*) filter (where action = 'export.csv')::int as csv,
                 count(*) filter (where action = 'export.pdf_zip')::int as zip from public.audit_logs`);
        return rows[0]!;
      });
    const before = await count();
    const csv = await csvRoute.GET(new Request(`http://local/invoices/export?kind=register&format=generic&${range}`));
    assert.equal(csv.status, 200);
    const body = await csv.text();
    assert.ok(body.includes("'=HYPERLINK(1)"));
    assert.equal(body.includes(",=HYPERLINK"), false);
    assert.equal(/,(proforma|delivery_challan),/.test(body), false, "only sales documents are exported as sales");
    const zip = await zipRoute.GET(new Request(`http://local/invoices/export/zip?source=all&${range}`));
    assert.equal(zip.status, 200);
    assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0, 2).toString(), "PK");
    const afterCount = await count();
    assert.equal(afterCount.csv, before.csv + 1);
    assert.equal(afterCount.zip, before.zip + 1);
  });

  it("GSTR-1: credit notes, INR conversion at the locked rate, exports, and India-only access", async () => {
    await as("admin");
    const rows = async (kind: string) => {
      const res = await csvRoute.GET(new Request(`http://local/invoices/export?kind=${kind}&${range}`));
      assert.equal(res.status, 200, `${kind}: ${res.status}`);
      return (await res.text()).trim().split("\r\n").slice(1).map((r) => r.split(","));
    };
    const paise = (v: string | number | null | undefined) => Math.round(Number(v) * 100);
    const hsn = `61${String(Date.now()).slice(-6)}`;
    const other = [{ productId: null, quantity: "2", unitPrice: "100", description: "GST export item", hsnSac: "9988", taxCode: null }];
    const sell = async (overrides: Record<string, unknown>) => {
      const order = ok(
        await orders.createOrderAction(
          manualOrder({ lines: [{ productId: null, quantity: "2", unitPrice: "100", description: "GST export item", hsnSac: hsn, taxCode: null }], ...overrides })
        )
      );
      const { invoiceId } = ok(
        await invoices.issueInvoiceAction({ orderId: order.orderId, documentType: "tax_invoice", dueDate: null, overrideCredit: false, notes: null, idempotencyKey: key("gst") })
      );
      const invoice = await orderQueries.getInvoice(invoiceId);
      assert.ok(invoice);
      return invoice;
    };
    const credit = async (invoice: Awaited<ReturnType<typeof sell>>) => {
      ok(
        await invoices.issueCreditNoteAction({
          invoiceId: invoice.id,
          lines: [{ invoiceItemId: invoice.items[0]!.id, quantity: "1" }],
          reason: "gst export test",
          restockCondition: null,
          idempotencyKey: key("gst-cn"),
        })
      );
      const note = await inTenant((tx) =>
        tx.execute<{ credit_number: string; taxable: string; amount: string }>(sql`
          select credit_number, round(subtotal * coalesce(exchange_rate, 1), 2)::text as taxable,
            round(amount * coalesce(exchange_rate, 1), 2)::text as amount
          from public.credit_notes where invoice_id = ${invoice.id}::uuid`)
      );
      return note[0]!;
    };
    ok(await invoices.createExchangeRateAction({ baseCurrency: "USD", quoteCurrency: "INR", rate: "83.1234567891" }));

    const b2csBefore = JSON.stringify((await rows("gstr1_b2cs")).filter((r) => r[1]?.startsWith("CA") || r[1] === ""));
    const registered = await sell({ customer: { name: "GST Buyer", phone: null, email: null, taxId: "27AAPFU0939F1ZV" } });
    const registeredNote = await credit(registered);
    const abroad = await sell({ currency: "USD", placeOfSupply: null, billingAddress: { countryCode: "US" } });
    // A later rate must not restate documents already issued.
    ok(await invoices.createExchangeRateAction({ baseCurrency: "USD", quoteCurrency: "INR", rate: "90" }));
    const abroadNote = await credit(abroad);
    assert.equal(abroad.currency, "USD");
    assert.equal(abroadNote.taxable, "8312.35", "one unit at 100 USD and the locked rate");

    const cdnr = (await rows("gstr1_cdnr")).filter((r) => r[2] === registeredNote.credit_number);
    assert.deepEqual([cdnr.length, cdnr[0]?.[0], cdnr[0]?.[4], cdnr[0]?.[8], cdnr[0]?.[11]], [1, "27AAPFU0939F1ZV", "C", registeredNote.amount, registeredNote.taxable]);
    const cdnur = (await rows("gstr1_cdnur")).filter((r) => r[1] === abroadNote.credit_number);
    assert.deepEqual([cdnur.length, cdnur[0]?.[0], cdnur[0]?.[4], cdnur[0]?.[8]], [1, "EXPWOP", "", "8312.35"]);
    const b2csAfter = (await rows("gstr1_b2cs")).filter((r) => r[1]?.startsWith("CA") || r[1] === "");
    assert.equal(JSON.stringify(b2csAfter), b2csBefore, "the export never reaches B2CS");

    // Shipping country decides, as in the tax engine: shipped abroad is an export, a gift shipped home is taxed here.
    const homeRow = async () => Number((await rows("gstr1_b2cs")).find((r) => r[1] === "27-Maharashtra" && r[2] === "18")?.[4] ?? 0);
    const homeBefore = await homeRow();
    const shipped = await sell({ currency: "USD", placeOfSupply: null, shippingAddress: { countryCode: "US" }, lines: other });
    const shippedNote = await credit(shipped);
    assert.equal(Number(shipped.taxTotal), 0);
    assert.equal((await rows("gstr1_cdnur")).find((r) => r[1] === shippedNote.credit_number)?.[0], "EXPWOP");
    assert.equal(await homeRow(), homeBefore, "shipped abroad stays out of B2CS");
    const gift = await sell({ billingAddress: { countryCode: "US" }, shippingAddress: { countryCode: "IN" }, lines: other });
    assert.ok(Number(gift.taxTotal) > 0);
    assert.equal(paise(await homeRow()) - paise(homeBefore), paise(gift.subtotal), "taxed at home stays in B2CS");
    const giftNote = await credit(gift);
    assert.equal(paise(await homeRow()) - paise(homeBefore), paise(gift.subtotal) - paise(giftNote.taxable));
    assert.equal((await rows("gstr1_cdnur")).some((r) => r[1] === giftNote.credit_number), false);

    // Two units sold and one credited on each invoice, under an HSN only this test uses.
    const net = [...(await rows("gstr1_hsn_b2b")), ...(await rows("gstr1_hsn_b2c"))].filter((r) => r[0] === hsn);
    assert.equal(net.reduce((sum, r) => sum + Number(r[3]), 0), 2);
    assert.equal(net.find((r) => r[5] === "0")?.[6], "8312.35");
    assert.equal(paise(net.find((r) => r[5] !== "0")?.[6]), paise(registered.subtotal) - paise(registeredNote.taxable));

    // The country is read from the tenant row: moving the workspace abroad closes GSTR-1, not the register.
    const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
    const setCountry = (country: string) => owner`update public.tenants set country_code = ${country} where id = ${TENANT_ONE}`;
    const exportsLogged = () =>
      inTenant(async (tx) => (await tx.execute<{ n: number }>(sql`select count(*)::int as n from public.audit_logs where action = 'export.csv'`))[0]!.n);
    try {
      await setCountry("AE");
      const logged = await exportsLogged();
      for (const kind of ["gstr1_b2b", "gstr1_b2cl", "gstr1_b2cs", "gstr1_cdnr", "gstr1_cdnur", "gstr1_nil", "gstr1_hsn_b2b", "gstr1_hsn_b2c", "gstr1_docs"]) {
        const res = await csvRoute.GET(new Request(`http://local/invoices/export?kind=${kind}&countryCode=IN&${range}`));
        assert.equal(res.status, 403, kind);
      }
      assert.equal(await exportsLogged(), logged, "a refused export is not logged as done");
      assert.equal((await csvRoute.GET(new Request(`http://local/invoices/export?kind=register&${range}`))).status, 200);
    } finally {
      await setCountry("IN");
      await owner.end();
    }
  });

  it("sales_rep sells on an open till at catalog price only, without cost, billing or export rights", async () => {
    await as("sales");
    const registers = await orderQueries.listPosRegisters();
    const till = registers.find((r) => r.id === registerId);
    assert.ok(till?.openSession, "a rep sees the open session on a shared till");
    ok(await pos.posCheckoutAction(sale([{ method: "cash", amount: "399" }])));
    denied(
      await pos.posCheckoutAction({ ...sale([{ method: "cash", amount: "1" }]), lines: [{ productId: product.id, quantity: "1", unitPrice: "1", description: null, hsnSac: null, taxCode: null }] }),
      "price_override"
    );
    denied(await pos.closePosSessionAction({ sessionId: till!.openSession!.id, countedCash: "0", notes: null, idempotencyKey: key("rep-close") }), "forbidden");
    denied(await orders.createOrderAction(manualOrder()), "forbidden");
    assert.equal((await csvRoute.GET(new Request(`http://local/invoices/export?kind=register&${range}`))).status, 403);
    const catalogView = JSON.stringify(await catalogQueries.listProducts({ q: product.sku }));
    assert.equal(catalogView.includes(COST), false, "cost must be stripped for sales_rep");
  });

  it("viewer and warehouse_staff are read-limited: no writes, no cost, no money for the warehouse", async () => {
    await as("viewer");
    denied(await pos.posCheckoutAction(sale([{ method: "cash", amount: "399" }])), "forbidden");
    denied(await orders.createOrderAction(manualOrder()), "forbidden");
    assert.equal((await zipRoute.GET(new Request(`http://local/invoices/export/zip?${range}`))).status, 403);
    assert.equal(JSON.stringify(await catalogQueries.listProducts({ q: product.sku })).includes(COST), false);

    await as("warehouse");
    const list = await orderQueries.listOrders({ page: 1, pageSize: 5 });
    assert.ok(list.rows.length > 0);
    const detail = await orderDetail(list.rows[0]!.id);
    assert.equal(detail.grandTotal, null);
    assert.equal(detail.items[0]?.unitPrice, null);
    assert.equal(detail.invoices.length === 0 || !JSON.stringify(detail.invoices).includes("grandTotal\":\""), true);
    await assert.rejects(orderQueries.listInvoices({ page: 1, pageSize: 5 }));
    assert.equal((await csvRoute.GET(new Request(`http://local/invoices/export?kind=register&${range}`))).status, 403);
    assert.equal(JSON.stringify(await catalogQueries.listProducts({ q: product.sku })).includes(COST), false);
    const ledger = await catalogQueries.listLedgerEntries({ productId: product.id });
    assert.equal(ledger.some((row) => row.actorName?.includes("@")), false, "no member emails for the warehouse");
  });
});
