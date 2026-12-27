/**
 * Integration: Phase 6.6 Part 1 virtual bundles against the local stack with real Supabase sessions
 * and real `withTenant()` transactions (only Next's request plumbing is stubbed):
 *   - virtual availability in search / lookup / detail and the quote stock badge,
 *   - POS / manual order / converted quote combo sales exploding into component stock,
 *   - concurrent opposite-order combo checkouts: no oversell, no deadlock,
 *   - marketplace fan-out to the bundle listing after a component mutation (virtual qty pushed),
 *   - component-level RTO receiving, derived cost visibility, CSV combo import.
 * Mutates Tenant #1 (local only; `npm run test:db` resets).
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
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.66" }),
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
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const pos = await import("@/app/(dashboard)/pos/actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const quotes = await import("@/app/(dashboard)/quotations/actions");
const logistics = await import("@/app/(dashboard)/logistics/actions");
const catalogQueries = await import("@/lib/catalog/queries");
const marketplace = await import("@/lib/marketplace/queries");
const orderQueries = await import("@/lib/orders/queries");
const crmQueries = await import("@/lib/crm/queries");
const lq = await import("@/lib/logistics/queries");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
let creds: Map<string, { email: string; password: string }>;
const jars = new Map<string, typeof requestState.jar>();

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

async function inTenant<T>(fn: Parameters<typeof withVerifiedTenant<T>>[2]): Promise<T> {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, TENANT_ONE, fn);
}

const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it66-${label}-${randomUUID()}`;

function ok<T>(res: { ok: true; data: T } | { ok: false; error: string }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return (res as { ok: true; data: T }).data;
}

let wh: string;
let registerId: string;
let connectionId: string;
const P: Record<string, { id: string; sku: string }> = {};

async function product(label: string, extra: Record<string, unknown> = {}): Promise<{ id: string; sku: string }> {
  const sku = `B66-${RUN}-${label}`;
  // Brand: the sandbox Amazon validator requires it for the bundle listing publish.
  const res = await catalog.createProductAction({ sku, name: `Bundle IT ${label}`, brand: "Acme", hsnSac: "6109", sellingPrice: "100", ...extra });
  return { id: ok(res).productId, sku };
}

async function bundle(label: string, items: [string, string][]): Promise<{ id: string; sku: string }> {
  return product(label, {
    sellingPrice: "180",
    isBundle: true,
    bundleItems: items.map(([componentProductId, quantity]) => ({ componentProductId, quantity })),
  });
}

async function receive(productId: string, quantity: string): Promise<void> {
  ok(
    await inventory.adjustStockAction({
      warehouseId: wh, productId, bucket: "available", movementType: "receipt", quantityDelta: quantity, idempotencyKey: key("stk"),
    })
  );
}

async function bal(productId: string): Promise<{ available: number; reserved: number; damaged: number }> {
  const rows = await inTenant((tx) =>
    tx.execute<{ available: string; reserved: string; damaged: string }>(sql`
      select coalesce(sum(available), 0)::text as available, coalesce(sum(reserved), 0)::text as reserved,
             coalesce(sum(damaged), 0)::text as damaged
      from public.stock_balances where product_id = ${productId}::uuid and warehouse_id = ${wh}::uuid`)
  );
  return { available: Number(rows[0]!.available), reserved: Number(rows[0]!.reserved), damaged: Number(rows[0]!.damaged) };
}

async function virtualAt(productId: string): Promise<number> {
  const hit = ok(await catalog.lookupProductAction({ code: (Object.values(P).find((p) => p.id === productId) ?? { sku: "" }).sku, warehouseId: wh }));
  assert.ok(hit);
  return Number(hit.available);
}

function posSale(lines: { productId: string; quantity: string }[], amount: string) {
  return {
    registerId,
    lines: lines.map((l) => ({ ...l, description: null, hsnSac: null, taxCode: null })),
    payments: [{ method: "cash" as const, amount, tendered: amount, reference: null }],
    customer: { name: null, phone: null, email: null, taxId: null },
    placeOfSupply: null,
    notes: null,
    idempotencyKey: key("pos"),
  };
}

/**
 * Open the pool's 10 connections one at a time before a concurrency burst. On Windows the Docker
 * port proxy can drop simultaneous cold TCP connects to 127.0.0.1:54322 (CONNECT_TIMEOUT), which
 * says nothing about the code under test; serial connects are reliable.
 */
async function warmPool(): Promise<void> {
  const held: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    held.push(getClient()`select pg_sleep(1.5)`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await Promise.all(held);
}

/** Tenant #1 prices include tax (see orders.test: 399 -> 399), so a till total is price x qty. */
function posTotal(lines: { price: number; quantity: string }[]): string {
  return lines.reduce((acc, l) => acc + l.price * Number(l.quantity), 0).toFixed(2);
}

describe("phase 6.6 virtual bundles (real sessions, real DB)", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    wh = (await catalogQueries.listWarehouses())[0]!.id;
    P.sku1 = await product("SKU1", { costPrice: "40" });
    P.sku2 = await product("SKU2", { costPrice: "20" });
    await receive(P.sku1.id, "30");
    await receive(P.sku2.id, "60");
    P.csku1 = await bundle("CSKU1", [[P.sku2.id, "1"], [P.sku1.id, "1"]]);
    P.csku2 = await bundle("CSKU2", [[P.sku2.id, "2"]]);
    registerId = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `B66-${RUN}`.slice(0, 20), name: "Bundle till" })).registerId;
    ok(await pos.openPosSessionAction({ registerId, openingFloat: "0", idempotencyKey: key("open") }));
  });
  after(async () => {
    await admin.end({ timeout: 5 });
    await getClient().end({ timeout: 5 });
  });

  it("search, lookup and detail report virtual availability; recipes reject bad quantities", async () => {
    await as("admin");
    const hits = ok(await catalog.searchProductsAction({ q: P.csku1.sku, warehouseId: wh }));
    const hit = hits.find((h) => h.id === P.csku1.id);
    assert.ok(hit?.isBundle);
    assert.equal(Number(hit.available), 30, "min(60 / 1, 30 / 1)");
    assert.equal(await virtualAt(P.csku2.id), 30, "floor(60 / 2)");
    const detail = await catalogQueries.getProductDetail(P.csku1.id);
    assert.ok(detail);
    assert.equal(Number(detail.bundleAvailability.find((b) => b.warehouseId === wh)!.available), 30);
    assert.equal(Number(detail.product.stock.available), 30, "list / detail total uses the same virtual rule");
    const bad = await catalog.setBundleItemsAction({ bundleProductId: P.csku2.id, items: [{ componentProductId: P.sku2.id, quantity: "1.5" }] });
    assert.equal(bad.ok, false);
  });

  it("derived bundle cost is visible to ops only, never to the sales rep", async () => {
    await as("ops");
    const detail = await catalogQueries.getProductDetail(P.csku1.id);
    assert.ok(detail && detail.product.costVisible);
    assert.equal(Number(detail.product.componentCost), 60);
    assert.equal(Number(detail.product.effectiveCost), 60);
    assert.equal(Number(detail.product.costPrice), 60, "the cost of a Product is calculated");
    await as("sales");
    const rep = await catalogQueries.getProductDetail(P.csku1.id);
    assert.ok(rep);
    assert.equal(rep.product.costVisible, false);
    assert.ok(!JSON.stringify(rep).includes("componentCost"));
    const hits = ok(await catalog.searchProductsAction({ q: P.csku1.sku, warehouseId: wh }));
    assert.ok(!JSON.stringify(hits).match(/cost|margin/i));
  });

  it("POS combo sale: one invoice line, component stock deducted once, replay safe", async () => {
    await as("admin");
    const lines = [{ productId: P.csku1.id, quantity: "2" }];
    const input = posSale(lines, posTotal([{ price: 180, quantity: "2" }]));
    const sale = ok(await pos.posCheckoutAction(input));
    assert.equal(ok(await pos.posCheckoutAction(input)).replayed, true);
    assert.equal((await bal(P.sku1.id)).available, 28);
    assert.equal((await bal(P.sku2.id)).available, 58);
    assert.deepEqual(await bal(P.csku1.id), { available: 0, reserved: 0, damaged: 0 }, "no balance row for a bundle");
    const invoiceLines = await inTenant((tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int as n from public.invoice_items where invoice_id = ${sale.invoiceId}::uuid`)
    );
    assert.equal(invoiceLines[0]!.n, 1);
  });

  it("concurrent opposite-recipe combo checkouts never oversell or deadlock", async () => {
    await as("admin");
    P.sku3 = await product("SKU3");
    P.sku4 = await product("SKU4");
    await receive(P.sku3.id, "3");
    await receive(P.sku4.id, "3");
    P.ka = await bundle("KA", [[P.sku3.id, "1"], [P.sku4.id, "1"]]);
    P.kb = await bundle("KB", [[P.sku4.id, "1"], [P.sku3.id, "1"]]);
    // KA locks SKU3 then SKU4 by recipe order, KB the reverse: sorted locking must prevent a deadlock.
    const total = posTotal([{ price: 180, quantity: "1" }]);
    await warmPool();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => pos.posCheckoutAction(posSale([{ productId: (i % 2 ? P.kb : P.ka).id, quantity: "1" }], total)))
    );
    const errors = results.flatMap((r) => (r.ok ? [] : [r.error]));
    assert.equal(results.filter((r) => r.ok).length, 3, JSON.stringify(results));
    assert.deepEqual(errors, ["insufficient_stock", "insufficient_stock", "insufficient_stock"]);
    assert.equal((await bal(P.sku3.id)).available, 0);
    assert.equal((await bal(P.sku4.id)).available, 0);
  });

  it("a component mutation fans out to the bundle listing and pushes the virtual quantity", async () => {
    await as("admin");
    const existing = (await marketplace.listChannelConnections()).find((c) => c.connectorId === "amazon_in" && c.mode === "sandbox");
    if (existing) {
      connectionId = existing.id;
      ok(await integrations.updateChannelConnectionAction({ connectionId, bufferStock: 0, maxListingQty: null, stockWarehouseIds: [wh] }));
    } else {
      connectionId = ok(
        await integrations.createChannelConnectionAction({ connectorId: "amazon_in", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] })
      ).connectionId;
    }
    const listingId = ok(
      await integrations.saveListingDraftAction({
        connectionId, productId: P.csku2.id, externalSku: P.csku2.sku, title: "Combo Two", sellingPrice: "180", mrp: "199", currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    ).listingId;
    ok(await integrations.publishListingAction({ listingId, idempotencyKey: key("pub") }));
    ok(await integrations.runSandboxSyncAction());
    ok(await integrations.runSandboxSyncAction());
    await receive(P.sku2.id, "3"); // 58 + 3 = 61 -> floor(61 / 2) = 30
    const queued = await inTenant((tx) =>
      tx.execute<{ n: number }>(sql`
        select count(*)::int as n from public.sync_jobs
        where listing_id = ${listingId}::uuid and job_type = 'inventory_push' and status = 'queued'`)
    );
    assert.equal(queued[0]!.n, 1, "exactly one queued push for the parent bundle listing");
    ok(await integrations.runSandboxSyncAction());
    assert.equal((await marketplace.getChannelListing(listingId))?.lastPushedQty, 30);
  });

  it("manual order + RTO: snapshot components on the order, graded per component on return", async () => {
    await as("admin");
    const before = await bal(P.sku2.id);
    const created = ok(
      await orders.createOrderAction({
        channel: "manual", warehouseId: wh, b2bAccountId: null, customer: { name: "Combo Buyer", phone: null, email: null, taxId: null },
        billingAddress: {}, shippingAddress: {}, slaDueAt: null, taxProfileId: null, placeOfSupply: "27", notes: null, confirm: true,
        lines: [{ productId: P.csku2.id, quantity: "2", description: null, hsnSac: null, taxCode: null }], idempotencyKey: key("ord"),
      })
    );
    assert.equal((await bal(P.sku2.id)).reserved, before.reserved + 4);
    let detail = await orderQueries.getOrder(created.orderId);
    assert.ok(detail);
    assert.equal(detail.items.length, 1);
    assert.deepEqual(detail.items[0]!.components.map((c) => [c.productId, Number(c.qtyPerBundle), Number(c.totalQty)]), [[P.sku2.id, 2, 4]]);
    ok(
      await orders.transitionOrderAction({
        orderId: created.orderId, toStatus: "shipped", expectedUpdatedAt: detail.updatedAt, reason: null, returnCondition: null,
        carrier: null, trackingNumber: null, idempotencyKey: key("ship"),
      })
    );
    const shipped = await bal(P.sku2.id);
    assert.equal(shipped.available, before.available - 4);

    const awb = `B66${RUN}RTO`.slice(0, 30);
    await admin`insert into public.shipments (tenant_id, order_id, route, provider, status, awb)
                values (${TENANT_ONE}, ${created.orderId}, 'manual', 'manual_transport', 'rto_in_transit', ${awb})`;
    await as("warehouse");
    const candidate = await lq.getRtoCandidate(awb);
    assert.ok(candidate?.receivable);
    const line = candidate.items[0]!;
    assert.equal(line.isBundle, true);
    const comp = line.components[0]!;
    assert.deepEqual([Number(comp.shipped), Number(comp.remaining)], [4, 4]);
    const over = await logistics.receiveRtoAction({
      awb, items: [{ orderItemId: line.orderItemId, componentId: comp.componentId, availableQty: "5", damagedQty: "0" }],
      closeShort: false, reason: null, creditNoteId: null, idempotencyKey: key("rto"),
    });
    assert.equal(over.ok, false);
    const input = {
      awb, items: [{ orderItemId: line.orderItemId, componentId: comp.componentId, availableQty: "3", damagedQty: "1" }],
      closeShort: false, reason: null, creditNoteId: null, idempotencyKey: key("rto"),
    };
    const received = ok(await logistics.receiveRtoAction(input));
    assert.equal(received.completed, true);
    const replay = await logistics.receiveRtoAction(input);
    assert.equal(replay.ok, true);
    const after = await bal(P.sku2.id);
    assert.equal(after.available, shipped.available + 3);
    assert.equal(after.damaged, shipped.damaged + 1);
    await as("admin");
    detail = await orderQueries.getOrder(created.orderId);
    assert.equal(Number(detail!.items[0]!.returnedQty), 2);
  });

  it("converted quote: stock badge is virtual and conversion deducts components", async () => {
    await as("admin");
    const draft = {
      dealId: null, leadId: null, contactId: null, b2bAccountId: null, priceListId: null, warehouseId: wh, assignedUserId: null,
      taxProfileId: null, placeOfSupply: "27", buyer: { name: "Quote Buyer", phone: null, email: null, taxId: null },
      billingAddress: {}, shippingAddress: {}, expiresAt: null, internalNotes: null, buyerNotes: null,
      lines: [{ productId: P.csku1.id, quantity: "2", description: null, hsnSac: null, taxCode: null }],
    };
    const preview = ok(await quotes.previewQuotationAction(draft as Parameters<typeof quotes.previewQuotationAction>[0]));
    const s1 = (await bal(P.sku1.id)).available;
    const s2 = (await bal(P.sku2.id)).available;
    assert.equal(Number(preview.lines[0]!.available), Math.min(s1, s2));
    const { quotationId } = ok(
      await quotes.saveQuotationAction({ ...draft, idempotencyKey: key("q") } as Parameters<typeof quotes.saveQuotationAction>[0])
    );
    let q = await crmQueries.getQuotation(quotationId);
    ok(await quotes.sendQuotationAction({ quotationId, expectedUpdatedAt: q!.updatedAt, expiresAt: null }));
    q = await crmQueries.getQuotation(quotationId);
    ok(await quotes.transitionQuotationAction({ quotationId, expectedUpdatedAt: q!.updatedAt, action: "accept", note: "ok" }));
    q = await crmQueries.getQuotation(quotationId);
    ok(
      await quotes.convertQuotationAction({
        quotationId, expectedUpdatedAt: q!.updatedAt, target: "tax_invoice", warehouseId: wh, dueDate: null, overrideCredit: true,
        notes: null, idempotencyKey: key("cv"),
      })
    );
    assert.equal((await bal(P.sku1.id)).available, s1 - 2);
    assert.equal((await bal(P.sku2.id)).available, s2 - 2);
  });

  it("CSV: simple rows then bundle rows in one atomic batch; stock on a bundle is refused", async () => {
    await as("admin");
    const header = "sku,name,selling_price,stock_qty,bundle_items";
    const nsku = `B66-${RUN}-CSVA`;
    const nkit = `B66-${RUN}-CSVK`;
    const form = (text: string, idempotencyKey?: string) => {
      const f = new FormData();
      f.set("file", new File([text], "combo.csv", { type: "text/csv" }));
      if (idempotencyKey) f.set("idempotencyKey", idempotencyKey);
      return f;
    };
    const bad = ok(await catalog.previewCatalogImportAction(form(`${header}\r\n${nkit},Kit,10,1,${nsku}:1`)));
    assert.equal(bad.rows[0]!.errors[0]!.code, "bundle_not_stockable");
    const text = `${header}\r\n${nkit},Kit,150,,${nsku.toLowerCase()}:1|${P.sku1.sku}:2\r\n${nsku},Part A,50,5,`;
    const preview = ok(await catalog.previewCatalogImportAction(form(text)));
    assert.equal(preview.summary.errors, 0, JSON.stringify(preview.rows));
    assert.equal(preview.summary.bundleCreate, 1);
    const kitRow = preview.rows.find((r) => r.sku === nkit)!;
    assert.equal(kitRow.isBundle, true);
    assert.equal(kitRow.bundleItems?.length, 2);
    const committed = ok(await catalog.commitCatalogImportAction(form(text, `csv:it66-${randomUUID()}`)));
    assert.equal(committed.status, "committed");
    const hit = ok(await catalog.lookupProductAction({ code: nkit, warehouseId: wh }));
    assert.ok(hit?.isBundle);
    const sku1 = (await bal(P.sku1.id)).available;
    assert.equal(Number(hit.available), Math.min(5, Math.floor(sku1 / 2)));
  });
});
