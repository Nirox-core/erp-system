/**
 * Integration: Phase 5B CRM, price lists, quotations, public link and conversion against the local
 * stack with real Supabase sessions, real `withTenant()` transactions and the real audit_writer
 * connection. Only Next's request plumbing is stubbed.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import { sql } from "drizzle-orm";
import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

let clientIp = "203.0.113.50";
mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": clientIp }),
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
const { closeAnonymousPools } = await import("@/lib/db");
const { getServerSessionContext } = await import("@/lib/auth/server");
const { listEntityHistory } = await import("@/lib/audit/query");
const { logNonSessionAction } = await import("@/lib/audit/log-action");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const b2b = await import("@/app/(dashboard)/b2b/actions");
const crm = await import("@/app/(dashboard)/crm/actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const marketplace = await import("@/lib/marketplace/queries");
const priceLists = await import("@/app/(dashboard)/price-lists/actions");
const quotes = await import("@/app/(dashboard)/quotations/actions");
const publicActions = await import("@/app/quote/[tenantSlug]/[token]/actions");
const staffPdf = await import("@/app/(dashboard)/quotations/[quotationId]/pdf/route");
const buyerPdf = await import("@/app/quote/[tenantSlug]/[token]/pdf/route");
const catalogQueries = await import("@/lib/catalog/queries");
const orderQueries = await import("@/lib/orders/queries");
const q = await import("@/lib/crm/queries");
const publicQuote = await import("@/lib/crm/public-quote");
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
const key = (label: string) => `it-5b-${label}-${randomUUID()}`;
const COST = "211.83";

function ok<T>(res: { ok: true; data: T } | { ok: false; error: string }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return (res as { ok: true; data: T }).data;
}
function denied(res: { ok: boolean; error?: string }, error: string): void {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, error, JSON.stringify(res));
  assert.ok(!JSON.stringify(res).includes(COST), "a failure must not carry a cost");
}

let wh: string;
let product: { id: string; sku: string };
let salesUserId: string;
let accountId: string;
let priceListId: string;
let leadId: string;
let dealId: string;

async function balances(): Promise<{ available: number; reserved: number; sales: number }> {
  const rows = await inTenant((tx) =>
    tx.execute<{ available: string; reserved: string; sales: number }>(sql`
      select b.available::text as available, b.reserved::text as reserved,
        (select count(*)::int from public.stock_ledger l where l.product_id = b.product_id and l.movement_type = 'sale') as sales
      from public.stock_balances b where b.product_id = ${product.id}::uuid and b.warehouse_id = ${wh}::uuid
    `)
  );
  return { available: Number(rows[0]!.available), reserved: Number(rows[0]!.reserved), sales: rows[0]!.sales };
}

const line = (quantity: string, unitPrice?: string) => ({
  productId: product.id,
  quantity,
  ...(unitPrice === undefined ? {} : { unitPrice }),
  description: null,
  hsnSac: null,
  taxCode: null,
});
function draft(overrides: Record<string, unknown> = {}) {
  return {
    dealId,
    leadId,
    contactId: null,
    b2bAccountId: accountId,
    priceListId: null,
    warehouseId: wh,
    assignedUserId: null,
    taxProfileId: null,
    placeOfSupply: "27",
    buyer: { name: "Buyer Co", phone: null, email: null, taxId: null },
    billingAddress: {},
    shippingAddress: {},
    expiresAt: null,
    internalNotes: "INTERNAL-ONLY walk-away price",
    buyerNotes: "Thank you",
    lines: [line("10")],
    ...overrides,
  };
}
const save = (overrides: Record<string, unknown> = {}) =>
  quotes.saveQuotationAction({ ...draft(), idempotencyKey: key("q"), ...overrides } as Parameters<typeof quotes.saveQuotationAction>[0]);
const detail = async (id: string) => {
  const d = await q.getQuotation(id);
  assert.ok(d);
  return d;
};
async function send(id: string) {
  const d = await detail(id);
  const sent = ok(await quotes.sendQuotationAction({ quotationId: id, expectedUpdatedAt: d.updatedAt, expiresAt: null }));
  const [, , slug, token] = sent.linkPath.split("/");
  assert.ok(slug && token);
  return { ...sent, slug, token };
}
const convert = async (id: string, target: "sales_order" | "proforma" | "delivery_challan" | "tax_invoice", k = key("cv")) => {
  const d = await detail(id);
  return quotes.convertQuotationAction({
    quotationId: id, expectedUpdatedAt: d.updatedAt, target, warehouseId: wh, dueDate: null, overrideCredit: true, notes: null, idempotencyKey: k,
  });
};

describe("phase 5B CRM, price lists and quotations (real sessions, real DB)", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    wh = (await catalogQueries.listWarehouses())[0]!.id;
    const sku = `Q5-${RUN}`;
    product = {
      sku,
      id: ok(
        await catalog.createProductAction({ sku, name: "Quoted Tee", brand: "Acme", hsnSac: "6109", sellingPrice: "399", mrp: "499", costPrice: COST })
      ).productId,
    };
    ok(
      await inventory.adjustStockAction({
        warehouseId: wh, productId: product.id, bucket: "available", movementType: "receipt", quantityDelta: "500", idempotencyKey: key("stk"),
      })
    );
    const rep = (await q.listAssignees()).find((a) => a.role === "sales_rep");
    assert.ok(rep);
    salesUserId = rep.userId;
    accountId = ok(
      await b2b.createB2bAccountAction({
        name: `IT Quote Buyer ${RUN}`, billingAddress: {}, shippingAddress: {}, placeOfSupply: "27", countryCode: "IN", creditLimit: "100000", creditTerms: "net_30",
      })
    ).accountId;
  });
  after(async () => {
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
  });

  it("price list: tiers are saved, replaced atomically and assigned to an account", async () => {
    await as("admin");
    const input = {
      name: `Wholesale ${RUN}`, description: null, currency: "INR",
      items: [{ productId: product.id, minQty: "1", unitPrice: "380" }, { productId: product.id, minQty: "10", unitPrice: "350" }],
    };
    priceListId = ok(await priceLists.savePriceListAction(input)).id;
    const list = await q.getPriceList(priceListId);
    assert.ok(list);
    assert.equal(list.items.length, 2);
    denied(
      await priceLists.savePriceListAction({
        ...input, id: priceListId, expectedUpdatedAt: list.updatedAt, items: [{ productId: randomUUID(), minQty: "1", unitPrice: "1" }],
      }),
      "not_found"
    );
    assert.equal((await q.getPriceList(priceListId))!.items.length, 2, "a refused save keeps the old tiers");
    const account = (await orderQueries.listB2bAccounts()).find((a) => a.id === accountId)!;
    ok(await crm.assignB2bAccountAction({ accountId, expectedUpdatedAt: account.updatedAt, priceListId, assignedUserId: salesUserId }));
    await as("sales");
    denied(await priceLists.savePriceListAction({ ...input, name: "Rep list" }), "forbidden");
  });

  it("a rep owns their leads and deals; stale and unassigned records are refused", async () => {
    await as("sales");
    leadId = ok(await crm.saveLeadAction({ title: `Lead ${RUN}`, b2bAccountId: accountId })).id;
    dealId = ok(await crm.saveDealAction({ name: `Deal ${RUN}`, leadId, b2bAccountId: accountId, amount: "3500" })).id;
    const card = (await q.getDealPipeline({ q: RUN }));
    assert.ok(JSON.stringify(card).includes(dealId));
    ok(await crm.saveContactAction({ leadId, fullName: "Asha", email: "asha@example.test", isPrimary: true }));
    ok(await crm.saveActivityAction({ activityType: "task", subject: "Call back", leadId, dueAt: new Date(Date.now() + 86_400_000).toISOString() }));
    assert.ok((await q.listOpenFollowUps()).some((a) => a.leadId === leadId));
    denied(await crm.moveDealStageAction({ id: dealId, expectedUpdatedAt: "2020-01-01T00:00:00Z", stage: "proposal" }), "stale");

    await as("admin");
    const foreign = ok(await crm.saveLeadAction({ title: `Admin lead ${RUN}` })).id;
    await as("sales");
    const leads = await q.listLeads({ q: RUN, page: 1, pageSize: 50 });
    assert.deepEqual(leads.rows.map((l) => l.id), [leadId]);
    denied(await crm.deleteLeadAction({ id: foreign, expectedUpdatedAt: new Date().toISOString() }), "not_found");
    assert.equal(await q.getCustomer360({ leadId: foreign }), null);
    await as("warehouse");
    denied(await crm.saveLeadAction({ title: "nope" }), "forbidden");
  });

  it("preview uses the account's quantity break; only managers see margin", async () => {
    await as("admin");
    const p = ok(await quotes.previewQuotationAction(draft()));
    assert.equal(p.lines[0]!.priceSource, "price_list");
    assert.equal(Number(p.lines[0]!.unitPrice), 350);
    assert.equal(p.priceListId, priceListId);
    assert.equal(Number(p.margin!.lines[0]!.costPrice), Number(COST));
    const small = ok(await quotes.previewQuotationAction(draft({ lines: [line("9")] })));
    assert.equal(Number(small.lines[0]!.unitPrice), 380);
    await as("sales");
    const rep = ok(await quotes.previewQuotationAction(draft()));
    assert.equal(rep.margin, null);
    assert.ok(!JSON.stringify(rep).includes(COST));
    assert.equal(rep.grandTotal, p.grandTotal);
  });

  it("a below-floor quote is blocked for the rep until a manager approves; no cost leaks", async () => {
    await as("sales");
    const before = await (async () => { await as("admin"); const b = await balances(); await as("sales"); return b; })();
    const saved = ok(await save({ lines: [line("10", "240")] }));
    assert.equal(saved.marginStatus, "below_floor");
    assert.equal(saved.requiresMarginApproval, true);
    const id = saved.quotationId;
    const rep = await detail(id);
    assert.equal(rep.view, "restricted");
    const text = JSON.stringify(rep);
    assert.ok(!text.includes(COST) && !/costPrice|marginPct|costTotal/i.test(text));
    denied(await quotes.sendQuotationAction({ quotationId: id, expectedUpdatedAt: rep.updatedAt, expiresAt: null }), "margin_approval");
    const blocked = await staffPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ quotationId: id }) });
    assert.equal(blocked.status, 409);
    ok(await quotes.transitionQuotationAction({ quotationId: id, expectedUpdatedAt: rep.updatedAt, action: "submit_margin", note: null }));
    const pending = await detail(id);
    denied(await quotes.decideQuotationMarginAction({ quotationId: id, expectedUpdatedAt: pending.updatedAt, approve: true, note: null }), "forbidden");

    await as("ops");
    const staff = await detail(id);
    assert.equal(staff.view, "staff");
    assert.equal(staff.view === "staff" && Number(staff.lines[0]!.costPrice), Number(COST));
    ok(await quotes.decideQuotationMarginAction({ quotationId: id, expectedUpdatedAt: staff.updatedAt, approve: true, note: "One-off" }));
    await as("sales");
    const history = await listEntityHistory("quotation", id);
    assert.ok(history.some((h) => h.action === "quote.margin_approved"));
    assert.ok(!/margin_pct|cost/i.test(JSON.stringify(history)), "rep history hides the margin");
    await send(id);
    await as("admin");
    assert.deepEqual(await balances(), before, "quoting never moves stock");
  });

  it("public link: buyer-safe read, PDF, revision, revocation, accept and repeat", async () => {
    await as("sales");
    const { quotationId: id } = ok(await save());
    const first = await send(id);
    requestState.jar = new (requestState.jar.constructor as new () => typeof requestState.jar)();

    const read = await publicQuote.getPublicQuote(first.slug, first.token);
    assert.ok(read.ok && "lines" in read.quote);
    const text = JSON.stringify(read);
    assert.ok(!text.includes(COST) && !text.includes("INTERNAL-ONLY") && !text.includes(TENANT_ONE) && !/margin|cost|tenant_?id/i.test(text), text);

    const pdf = await buyerPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ tenantSlug: first.slug, token: first.token }) });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get("cache-control"), "no-store");
    assert.equal(pdf.headers.get("referrer-policy"), "no-referrer");
    assert.equal(pdf.headers.get("x-robots-tag"), "noindex, nofollow");
    const bytes = Buffer.from(await pdf.arrayBuffer()).toString("latin1");
    assert.ok(bytes.startsWith("%PDF-") && !bytes.includes(COST) && !bytes.includes("INTERNAL-ONLY"));

    const reply = (token: string, action: "accept" | "request_changes", message: string | null = null) =>
      publicActions.respondToQuoteAction({ tenantSlug: first.slug, token, action, name: "Asha Buyer", message });
    assert.deepEqual(await reply(first.token, "request_changes"), { ok: false, reason: "invalid", field: "message" });
    assert.deepEqual(await reply(first.token, "request_changes", "Cheaper please"), { ok: true, applied: true, state: "revision_requested" });

    await as("sales");
    const asked = await detail(id);
    assert.equal(asked.buyerMessage, "Cheaper please");
    const v2 = ok(await save({ quotationId: id, expectedUpdatedAt: asked.updatedAt, revise: true, changeSummary: "Discount", discount: { type: "percent", value: "2" } }));
    assert.equal(v2.revision, 2);
    const second = await send(id);
    assert.deepEqual(await publicQuote.getPublicQuote(first.slug, first.token), { ok: false, reason: "unavailable" });
    const revisions = (await detail(id)).revisions;
    assert.equal(revisions.length, 1);
    assert.ok(!/cost|margin|INTERNAL-ONLY/i.test(JSON.stringify(revisions[0]!.snapshot)));

    assert.deepEqual(await reply(second.token, "accept"), { ok: true, applied: true, state: "accepted" });
    assert.deepEqual(await reply(second.token, "accept"), { ok: true, applied: false, state: "accepted" });

    await as("admin");
    const rows = await inTenant((tx) =>
      tx.execute<{ kind: string; actor_type: string; metadata: Record<string, unknown> }>(sql`
        select jsonb_typeof(metadata) as kind, actor_type::text as actor_type, metadata
        from public.audit_logs where entity_id = ${id} and action = 'quote.accepted'
      `)
    );
    assert.equal(rows.length, 1, "a repeated accept writes no second audit row");
    assert.equal(rows[0]!.kind, "object");
    assert.equal(rows[0]!.actor_type, "public_link");
    assert.ok(!JSON.stringify(rows[0]).includes(second.token) && !JSON.stringify(rows[0]).includes(clientIp));
  });

  it("converts once into a tax invoice with the same totals and deducts stock atomically", async () => {
    await as("sales");
    const { quotationId: id } = ok(await save());
    await send(id);
    const sent = await detail(id);
    ok(await quotes.transitionQuotationAction({ quotationId: id, expectedUpdatedAt: sent.updatedAt, action: "accept", note: "Asha" }));
    denied(await convert(id, "tax_invoice"), "forbidden");
    await as("admin");
    const before = await balances();
    const k = key("cv");
    const d = await detail(id);
    const request = {
      quotationId: id, expectedUpdatedAt: d.updatedAt, target: "tax_invoice" as const, warehouseId: wh, dueDate: null, overrideCredit: true, notes: null,
    };
    const both = await Promise.all([
      quotes.convertQuotationAction({ ...request, idempotencyKey: k }),
      quotes.convertQuotationAction({ ...request, idempotencyKey: k }),
    ]);
    const [a, b] = both.map(ok);
    assert.equal(a!.orderId, b!.orderId);
    assert.deepEqual([a!.replayed, b!.replayed].sort(), [false, true]);
    denied(await convert(id, "sales_order"), "quote_converted");
    const invoice = await orderQueries.getInvoice(a!.invoiceId!);
    assert.equal(Number(invoice!.grandTotal), Number(d.grandTotal));
    const now = await balances();
    assert.equal(now.available, before.available - 10);
    assert.equal(now.reserved, before.reserved);
    assert.equal(now.sales, before.sales + 1);
    assert.equal((await detail(id)).status, "converted");
  });

  it("holds stock on accept, releases it on cancel, and reserves once for a sales order", async () => {
    await as("admin");
    const start = await balances();
    const accepted = async () => {
      const { quotationId: id } = ok(await save({ reserveOnAccept: true }));
      const link = await send(id);
      const res = await publicActions.respondToQuoteAction({ tenantSlug: link.slug, token: link.token, action: "accept", name: "Asha", message: null });
      assert.ok(res.ok && res.applied);
      return id;
    };
    const first = await accepted();
    assert.equal((await balances()).reserved, start.reserved + 10);
    const d = await detail(first);
    ok(await quotes.transitionQuotationAction({ quotationId: first, expectedUpdatedAt: d.updatedAt, action: "cancel", note: null }));
    assert.deepEqual(await balances(), start);
    const second = await accepted();
    ok(await convert(second, "sales_order"));
    const now = await balances();
    assert.deepEqual([now.available, now.reserved, now.sales], [start.available - 10, start.reserved + 10, start.sales]);
  });

  it("staff lists, PDF, settings, funnel, simulator gate and customer 360 follow the role", async () => {
    await as("admin");
    const { quotationId: id } = ok(await save({ assignedUserId: null, dealId: null, leadId: null, b2bAccountId: null }));
    const pdf = await staffPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ quotationId: id }) });
    assert.equal(pdf.status, 200);
    const opened = await inTenant((tx) => tx.execute<{ type: string; n: number }>(sql`
      select metadata->>'document_type' as type, count(*)::int as n from public.audit_logs where action = 'document.opened' and entity_id = ${id} group by 1`));
    assert.deepEqual([...opened].map((r) => [r.type, r.n]), [["quotation", 1]]);
    denied(await quotes.simulateBuyerResponseAction({ quotationId: id, action: "accept", message: null }), "quote_state");
    const settings = await q.getQuoteSettings();
    ok(
      await quotes.saveQuoteSettingsAction({
        ...(settings.updatedAt ? { expectedUpdatedAt: settings.updatedAt } : {}),
        minMarginPct: settings.minMarginPct ?? "10", validityDays: settings.validityDays, reserveOnAccept: settings.reserveOnAccept, defaultTerms: "Net 15",
      })
    );
    assert.equal((await q.getQuoteSettings()).defaultTerms, "Net 15");
    assert.ok((await q.getQuoteFunnel()).length > 0);
    const full = await q.getCustomer360({ b2bAccountId: accountId });
    assert.ok(full?.credit && full.quotations.length > 0 && full.orders.length > 0);

    await as("sales");
    assert.equal((await q.getQuoteSettings()).minMarginPct, null);
    denied(await quotes.saveQuoteSettingsAction({ minMarginPct: "0", validityDays: 1 }), "forbidden");
    assert.equal(await q.getQuotation(id), null, "another owner's unlinked quote reads as missing");
    const hidden = await staffPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ quotationId: id }) });
    assert.equal(hidden.status, 404);
    const mine = await q.getCustomer360({ leadId });
    assert.ok(mine?.account && mine.deals.length > 0 && mine.contacts.length === 1 && mine.activities.length > 0);
    assert.equal(mine.credit, null);
    assert.ok(!/cost|margin_?pct/i.test(JSON.stringify(mine)));
    assert.ok((await q.listQuotations({ q: "Buyer Co", page: 1, pageSize: 100 })).rows.every((r) => r.id !== id));

    await as("viewer");
    assert.equal((await detail(id)).view, "restricted");
    denied(await save(), "forbidden");
  });

  it("buyer response moves the deal, notifies once, and an expired or foreign-slug link is refused", async () => {
    await as("admin");
    const deal = ok(await crm.saveDealAction({ name: `Signal ${RUN}`, leadId, b2bAccountId: accountId, amount: "100" })).id;
    const { quotationId: id } = ok(await save({ dealId: deal }));
    const link = await send(id);
    const respond = (action: "accept" | "request_changes", message: string | null = null) =>
      publicActions.respondToQuoteAction({ tenantSlug: link.slug, token: link.token, action, name: "Asha", message });
    assert.deepEqual(await publicQuote.getPublicQuote("some-other-workspace", link.token), { ok: false, reason: "unavailable" });

    const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
    try {
      const stage = async () => (await admin<{ stage: string }[]>`select stage from public.crm_deals where id = ${deal}`)[0]!.stage;
      assert.equal(await stage(), "proposal");
      await admin`update public.quotations set expires_at = now() - interval '1 minute' where id = ${id}`;
      const expired = await publicQuote.getPublicQuote(link.slug, link.token);
      assert.ok(expired.ok && expired.quote.state === "expired" && !("lines" in expired.quote));
      assert.deepEqual(await respond("accept"), { ok: false, reason: "expired" });
      const pdf = await buyerPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ tenantSlug: link.slug, token: link.token }) });
      assert.equal(pdf.status, 410);

      await admin`update public.quotations set expires_at = now() + interval '1 day' where id = ${id}`;
      assert.ok((await respond("request_changes", "Lower, please")).ok);
      assert.equal(await stage(), "negotiation");
      assert.ok((await respond("accept")).ok);
      assert.equal(await stage(), "won");
      const notes = await admin<{ event_type: string; deep_link: string }[]>`
        select event_type, deep_link from public.notifications where deep_link like ${"%" + id} order by event_type`;
      assert.deepEqual(notes.map((n) => n.event_type), ["quote.accepted", "quote.revision_requested"]);
      assert.equal(notes[0]!.deep_link, `/quotations?quotationId=${id}`);
    } finally {
      await admin.end();
    }
  });

  it("conversion enqueues a marketplace stock push for a live listing; a rep cannot move held stock", async () => {
    await as("admin");
    const connections = await marketplace.listChannelConnections();
    const connectionId =
      connections.find((c) => c.connectorId === "amazon_in" && c.mode === "sandbox")?.id ??
      ok(await integrations.createChannelConnectionAction({ connectorId: "amazon_in", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] }))
        .connectionId;
    ok(await integrations.updateChannelConnectionAction({ connectionId, bufferStock: 0, maxListingQty: null, stockWarehouseIds: [wh] }));
    const listing = ok(
      await integrations.saveListingDraftAction({
        connectionId, productId: product.id, externalSku: product.sku, title: "Quoted Tee live", sellingPrice: "399", mrp: "499", currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    );
    ok(await integrations.publishListingAction({ listingId: listing.listingId, idempotencyKey: key("pub") }));
    ok(await integrations.runSandboxSyncAction());
    assert.equal((await marketplace.getChannelListing(listing.listingId))?.status, "live");

    const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
    const pushes = async () =>
      (await admin<{ n: number }[]>`select count(*)::int as n from public.sync_jobs
         where listing_id = ${listing.listingId} and job_type = 'inventory_push' and status = 'queued'`)[0]!.n;
    try {
      await as("sales");
      const { quotationId: id } = ok(await save({ reserveOnAccept: true }));
      await send(id);
      const start = await (async () => { await as("admin"); const b = await balances(); await as("sales"); return b; })();
      let d = await detail(id);
      ok(await quotes.transitionQuotationAction({ quotationId: id, expectedUpdatedAt: d.updatedAt, action: "accept", note: "Asha" }));
      await as("admin");
      assert.deepEqual(await balances(), start, "a rep-recorded acceptance moves no stock");
      await as("sales");
      d = await detail(id);
      denied(await quotes.transitionQuotationAction({ quotationId: id, expectedUpdatedAt: d.updatedAt, action: "release_stock", note: null }), "forbidden");

      await as("admin");
      await admin`delete from public.sync_jobs where listing_id = ${listing.listingId} and status = 'queued'`;
      ok(await convert(id, "tax_invoice"));
      assert.equal(await pushes(), 1);
    } finally {
      await admin.end();
    }
  });

  it("non-session audit rows store JSON objects, not encoded strings", async () => {
    const marker = `it-5b-${randomUUID()}`;
    await logNonSessionAction({ actorType: "system", action: "auth.access_denied", entityType: "route", entityId: marker, tenantId: TENANT_ONE, status: "denied", metadata: { probe: 1 } });
    await as("admin");
    const rows = await inTenant((tx) =>
      tx.execute<{ kinds: string }>(sql`
        select concat_ws(',', jsonb_typeof(metadata), jsonb_typeof(old_values), jsonb_typeof(new_values)) as kinds
        from public.audit_logs where entity_id = ${marker}
      `)
    );
    assert.deepEqual(rows.map((r) => r.kinds), ["object,object,object"]);
  });

  it("limits anonymous traffic per client", async () => {
    clientIp = "203.0.113.99";
    const token = "A".repeat(43);
    const results = [];
    for (let i = 0; i < 13; i += 1) {
      const res = await buyerPdf.GET(new Request("http://localhost/x"), { params: Promise.resolve({ tenantSlug: "founder", token }) });
      results.push(res.status);
    }
    assert.deepEqual([...new Set(results.slice(0, 12))], [404]);
    assert.equal(results[12], 429);
  });
});
