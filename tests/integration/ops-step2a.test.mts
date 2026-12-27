/**
 * Integration: Ops Step 2A backend with real Supabase sessions, withTenant() transactions and server actions: item types, purchase cost and
 * extra costs, associated items (boxes, tape) and services on orders, quotes, POS, purchase orders, pick lists and packing, who sees costs,
 * CSV type column, two sales racing for the last box. Mutates the local database only (`npm run test:db` resets it).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.97" }) },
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

const { getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const exportRoute = await import("@/app/(dashboard)/catalog/export/route");
const sampleRoute = await import("@/app/(dashboard)/catalog/import/sample/route");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const invoices = await import("@/app/(dashboard)/invoices/actions");
const lists = await import("@/app/(dashboard)/logistics/pick-lists/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const packing = await import("@/app/(dashboard)/logistics/packing/actions");
const pos = await import("@/app/(dashboard)/pos/actions");
const priceLists = await import("@/app/(dashboard)/price-lists/actions");
const procurement = await import("@/app/(dashboard)/procurement/actions");
const quotes = await import("@/app/(dashboard)/quotations/actions");
const { listEntityHistory } = await import("@/lib/audit/query");
const catalogQueries = await import("@/lib/catalog/queries");
const marketplace = await import("@/lib/marketplace/queries");
const pickQueries = await import("@/lib/logistics/pick-lists");
const pq = await import("@/lib/procurement/queries");
const rq = await import("@/lib/returns/queries");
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
type Refusal = { ok: boolean; error?: string; detail?: string | null; fieldErrors?: Record<string, string[] | undefined> };
function ok<T>(res: { ok: boolean; data?: T }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.data as T;
}
function denied(res: Refusal, error: string, detail?: string): void {
  assert.equal(res.ok, false, "expected a refusal");
  assert.equal(res.error, error, JSON.stringify(res));
  if (detail !== undefined) assert.equal(res.detail, detail, JSON.stringify(res));
}
const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it2a-${label}-${randomUUID()}`;
const keysOf = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(keysOf) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)]) : []);
const costKeys = (v: unknown) => keysOf(v).filter((k) => /cost|margin/i.test(k) && k !== "costVisible");

let wh: string;
let soap: string;
let box: string;
let tape: string;
let wrap: string;
let set: string;

const EXTRAS = [{ label: "Shipping", basis: "percent" as const, value: "8" }, { label: "Packing charge", basis: "amount" as const, value: "3.00" }];
const stamp = async (id: string) => (await catalogQueries.getProductDetail(id))!.product.updatedAt;
const staff = async (id: string) => {
  const d = await catalogQueries.getProductDetail(id);
  assert.ok(d && d.product.costVisible);
  return d.product;
};
type Update = Parameters<typeof catalog.updateProductAction>[0];
/** The whole form, as the drawer sends it. */
async function edit(id: string, change: Record<string, unknown>) {
  const p = await staff(id);
  return catalog.updateProductAction({
    productId: id, expectedUpdatedAt: p.updatedAt, sku: p.sku, name: p.name, sellingPrice: p.sellingPrice, purchaseCost: p.purchaseCost, trackInventory: p.trackInventory,
    taxCode: p.taxCode, ...change,
  } as Update);
}
const stock = async (id: string) => Number((await owner<{ a: string }[]>`select coalesce(sum(available), 0)::text as a from public.stock_balances where product_id = ${id}`)[0].a);
const taken = async (orderId: string) => (await owner<{ t: string }[]>`select string_agg(quantity_needed::float || ':' || quantity_taken::float, ',' order by product_id = ${tape}) as t from public.order_associated_items where order_id = ${orderId}`)[0].t;
const receive = async (productId: string, quantity: string, movementType: "receipt" | "adjustment" = "receipt") =>
  ok(await inventory.adjustStockAction({ warehouseId: wh, productId, movementType, quantityDelta: quantity, ...(movementType === "adjustment" ? { reason: "test count" } : {}), idempotencyKey: key("adj") }));
const orderInput = (lines: [string, string][]) => ({
  channel: "manual", warehouseId: wh, b2bAccountId: null, paymentType: "prepaid", currency: "INR", taxProfileId: null, placeOfSupply: "27",
  customer: { name: `Step2A ${RUN}`, phone: null, email: null, taxId: null }, billingAddress: { countryCode: "IN" }, shippingAddress: { countryCode: "IN" },
  slaDueAt: null, reverseCharge: false, notes: null, confirm: true, idempotencyKey: key("ord"),
  lines: lines.map(([productId, quantity]) => ({ productId, quantity, unitPrice: "100", description: null, hsnSac: null, taxCode: null })),
}) as unknown as Parameters<typeof orders.createOrderAction>[0];
const order = async (lines: [string, string][]) => ok(await orders.createOrderAction(orderInput(lines))).orderId;
async function move(orderId: string, toStatus: "packed" | "shipped" | "cancelled") {
  const [o] = await owner<{ at: string }[]>`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from public.orders where id = ${orderId}`;
  return orders.transitionOrderAction({ orderId, toStatus, expectedUpdatedAt: o.at, reason: toStatus === "cancelled" ? "test over" : null, idempotencyKey: key("move") });
}

before(async () => {
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  [{ id: wh }] = await owner<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at limit 1`;
  await as("ops");
  const create = async (input: Parameters<typeof catalog.createProductAction>[0]) => ok(await catalog.createProductAction(input)).productId;
  soap = await create({ sku: `SOAP-${RUN}`, name: "Step2A soap", sellingPrice: "200", purchaseCost: "100.00", extraCosts: EXTRAS });
  box = await create({ sku: `GBOX-${RUN}`, name: "Step2A gift box", itemKind: "associated", purchaseCost: "12", reorderPoint: 5 });
  tape = await create({ sku: `TAPE-${RUN}`, name: "Step2A tape", itemKind: "associated", purchaseCost: "0", trackInventory: false });
  wrap = await create({ sku: `WRAP-${RUN}`, name: "Step2A wrapping", itemKind: "service", sellingPrice: "50", isTransportService: false });
  set = await create({
    sku: `SET-${RUN}`, name: "Step2A gift set", sellingPrice: "500", isBundle: true, extraCosts: [{ label: "Packing charge", basis: "amount", value: "3" }],
    bundleItems: [{ componentProductId: soap, quantity: "2" }, { componentProductId: box, quantity: "1" }, { componentProductId: tape, quantity: "1" }],
  });
  await receive(soap, "100");
});
after(async () => {
  await owner.end();
  await closeAnonymousPools();
  await getClient().end({ timeout: 5 });
});

describe("Step 2A: types and costs", { concurrency: false }, () => {
  it("item 111.00 and Product 237.00, with the breakdown; other roles get no cost key", async () => {
    await as("admin");
    const item = await staff(soap);
    assert.deepEqual([item.purchaseCost, item.extraCost, item.costPrice, item.marginPct], ["100.0000", "11.0000", "111.0000", "44.50"]);
    assert.deepEqual(item.extraCosts, [{ label: "Shipping", basis: "percent", value: "8.0000", sortOrder: 0 }, { label: "Packing charge", basis: "amount", value: "3.0000", sortOrder: 1 }]);
    const product = await staff(set);
    assert.deepEqual([product.componentCost, product.extraCost, product.costPrice, product.purchaseCost], ["234.0000", "3.0000", "237.0000", null]);
    const parts = (await catalogQueries.getProductDetail(set))!.bundleItems;
    assert.deepEqual(parts.map((b) => b.itemKind), ["goods", "associated", "associated"]);
    for (const who of ["warehouse", "sales", "viewer"]) {
      await as(who);
      for (const id of [soap, set]) assert.deepEqual(costKeys(await catalogQueries.getProductDetail(id)), [], who);
      assert.deepEqual(costKeys(await catalogQueries.listProducts({ q: RUN })), [], who);
    }
  });

  it("history shows the breakdown to managers only, in one entry per save", async () => {
    await as("admin");
    ok(await edit(soap, { extraCosts: [...EXTRAS, { label: "Handling", basis: "amount", value: "1.5" }] }));
    assert.equal((await staff(soap)).costPrice, "112.5000");
    ok(await edit(soap, { extraCosts: EXTRAS }));
    const saves = await owner<{ n: number }[]>`select count(*)::int as n from public.audit_logs where entity_id = ${soap} and action like 'catalog.%'`;
    assert.equal(saves[0].n, 3, "created and two edits");
    const mine = JSON.stringify(await listEntityHistory("product", soap));
    assert.match(mine, /Handling/);
    assert.match(mine, /purchase_cost/);
    for (const who of ["warehouse", "sales", "viewer"]) {
      await as(who);
      let seen = "";
      try {
        seen = JSON.stringify(await listEntityHistory("product", soap));
      } catch (err) {
        // Roles without history get nothing at all.
        assert.match((err as Error).name, /Forbidden/, who);
      }
      assert.doesNotMatch(seen, /Handling|Packing charge|_cost|112\.5|111\.0/, who);
    }
  });

  it("an update that leaves the new fields out changes none of them; a stale tab is refused and writes nothing", async () => {
    await as("ops");
    const old = await stamp(soap);
    ok(await edit(soap, { name: "Step2A soap bar" }));
    const now = await staff(soap);
    assert.deepEqual([now.name, now.costPrice, now.extraCosts.length, now.itemKind], ["Step2A soap bar", "111.0000", 2, "goods"]);
    denied(await edit(soap, { expectedUpdatedAt: old, extraCosts: [], purchaseCost: "1" }), "stale");
    assert.equal((await staff(soap)).costPrice, "111.0000");
    // The other tab only changed the extras: that counts as a change too.
    const seen = await stamp(set);
    ok(await edit(set, { purchaseCost: null, extraCosts: [{ label: "Packing charge", basis: "amount", value: "3" }] }));
    denied(await edit(set, { purchaseCost: null, expectedUpdatedAt: seen }), "stale");
    // The older name still means the price paid, never the full cost.
    ok(await edit(soap, { purchaseCost: undefined, costPrice: "100" }));
    assert.equal((await staff(soap)).costPrice, "111.0000");
  });

  it("wrong input is refused with the field", async () => {
    await as("ops");
    const bad = async (change: Record<string, unknown>, field: string, id = soap) => {
      const res: Refusal = await edit(id, change);
      denied(res, "invalid_input");
      assert.ok(res.fieldErrors?.[field], `${field}: ${JSON.stringify(res)}`);
    };
    await bad({ extraCosts: Array.from({ length: 21 }, () => EXTRAS[0]) }, "extraCosts");
    await bad({ isTransportService: true }, "itemKind");
    await bad({ itemKind: "service", purchaseCost: null }, "itemKind", set);
    await bad({ purchaseCost: "10" }, "purchaseCost", set);
    denied(await catalog.setBundleItemsAction({ bundleProductId: set, items: [{ componentProductId: box, quantity: "1" }] }), "item_type_not_allowed", "selling_item_required");
    denied(await catalog.setBundleItemsAction({ bundleProductId: set, items: [{ componentProductId: soap, quantity: "1" }, { componentProductId: wrap, quantity: "1" }] }), "item_type_not_allowed", "service_item");
    denied(await catalog.createProductAction({ sku: `NOPE-${RUN}`, name: "x", isBundle: true, bundleItems: [{ componentProductId: tape, quantity: "1" }] }), "item_type_not_allowed", "selling_item_required");
    assert.equal((await catalogQueries.getProductDetail(set))!.bundleItems.length, 3);
    for (const who of ["warehouse", "sales", "viewer"]) {
      await as(who);
      denied(await catalog.createProductAction({ sku: `NO-${RUN}`, name: "x", purchaseCost: "1" }), "forbidden");
      denied(await catalog.getTenantDefaultExtraCosts(), "forbidden");
      denied(await catalog.saveTenantDefaultExtraCostsAction([], null), "forbidden");
    }
  });

  it("default extra costs: saved with a version, one audit row, a stale save refused", async () => {
    await as("ops");
    const start = ok(await catalog.getTenantDefaultExtraCosts());
    const saved = ok(await catalog.saveTenantDefaultExtraCostsAction(EXTRAS, start.updatedAt));
    assert.equal(saved.lines.length, 2);
    denied(await catalog.saveTenantDefaultExtraCostsAction([], start.updatedAt), "stale");
    assert.deepEqual(ok(await catalog.getTenantDefaultExtraCosts()), saved);
    assert.equal((await staff(box)).costPrice, "12.0000", "existing products keep their cost");
    const [log] = await owner<{ n: number }[]>`select count(*)::int as n from public.audit_logs where action = 'catalog.default_extra_costs_updated' and new_values::text like '%Packing charge%' and created_at > now() - interval '1 minute'`;
    assert.equal(log.n, 1);
    ok(await catalog.saveTenantDefaultExtraCostsAction([], saved.updatedAt));
  });

  it("filters and pickers offer the right types", async () => {
    await as("admin");
    const skus = async (f: Record<string, unknown>) => (await catalogQueries.listProducts({ q: RUN, pageSize: 50, ...f })).rows.map((r) => r.sku.split("-")[0]).sort();
    assert.deepEqual(await skus({ section: "items" }), ["GBOX", "SOAP", "TAPE", "WRAP"]);
    assert.deepEqual(await skus({ section: "products" }), ["SET"]);
    assert.deepEqual(await skus({ itemKind: "associated" }), ["GBOX", "TAPE"]);
    assert.deepEqual(await skus({ itemKind: "goods" }), ["SOAP"]);
    const pick = async (purpose?: "sell" | "purchase" | "stock" | "component" | "publish") => ok(await catalog.searchProductsAction({ q: RUN, purpose })).map((h) => h.sku.split("-")[0]).sort();
    assert.deepEqual(await pick(), ["SET", "SOAP", "WRAP"]);
    assert.deepEqual(await pick("purchase"), ["GBOX", "SOAP", "TAPE"]);
    assert.deepEqual(await pick("component"), ["GBOX", "SOAP", "TAPE"]);
    assert.deepEqual(await pick("stock"), ["GBOX", "SOAP"]);
    assert.deepEqual(await pick("publish"), ["SET", "SOAP"]);
    assert.equal(ok(await catalog.lookupProductAction({ code: `GBOX-${RUN}` })), null, "a scanned box is not sold");
    assert.equal(ok(await catalog.lookupProductAction({ code: `WRAP-${RUN}` }))?.itemKind, "service");
    assert.equal(ok(await catalog.lookupProductAction({ code: `GBOX-${RUN}`, purpose: "purchase" }))?.id, box);
  });
});

describe("Step 2B: one save for a Product", { concurrency: false }, () => {
  const recipe = async () => (await catalogQueries.getProductDetail(set))!.bundleItems.map((b) => `${b.sku.split("-")[0]}:${Number(b.quantity)}`).sort();
  const audits = async () => (await owner<{ n: number }[]>`select count(*)::int as n from public.audit_logs where entity_id = ${set}`)[0].n;
  const items = (...lines: [string, string][]) => lines.map(([componentProductId, quantity]) => ({ componentProductId, quantity }));

  it("name, items and extra costs go in together, with one history row that shows both recipes", async () => {
    await as("ops");
    const before = await audits();
    ok(await edit(set, { name: "Step2A gift set XL", bundleItems: items([soap, "3"], [box, "1"], [tape, "1"]), extraCosts: [{ label: "Packing charge", basis: "amount", value: "4" }] }));
    assert.deepEqual(await recipe(), ["GBOX:1", "SOAP:3", "TAPE:1"]);
    const now = await staff(set);
    assert.deepEqual([now.name, now.componentCost, now.costPrice], ["Step2A gift set XL", "345.0000", "349.0000"]);
    assert.equal(await audits(), before + 1);
    const [row] = await owner<{ was: string; is: string }[]>`
      select old_values->>'bundle_items' as was, new_values->>'bundle_items' as is from public.audit_logs where entity_id = ${set} order by created_at desc limit 1`;
    assert.notEqual(row.was, row.is);
    ok(await edit(set, { name: "Step2A gift set", bundleItems: items([soap, "2"], [box, "1"], [tape, "1"]), extraCosts: [{ label: "Packing charge", basis: "amount", value: "3" }] }));
    assert.equal((await staff(set)).costPrice, "237.0000");
  });

  it("left out = unchanged; a refused recipe or a stale tab changes nothing at all", async () => {
    await as("ops");
    const was = await recipe();
    const seen = await stamp(set);
    ok(await edit(set, { name: "Step2A gift set" }));
    assert.deepEqual(await recipe(), was);
    const before = await audits();
    denied(await edit(set, { expectedUpdatedAt: seen, name: "Lost", bundleItems: items([soap, "9"]) }), "stale");
    denied(await edit(set, { name: "Lost", bundleItems: items([box, "1"]) }), "item_type_not_allowed", "selling_item_required");
    denied(await edit(set, { name: "Lost", bundleItems: items([soap, "1"], [wrap, "1"]) }), "item_type_not_allowed", "service_item");
    for (const [lines, code] of [[[], "required"], [items([soap, "1"], [soap, "2"]), "duplicate_component"], [items([set, "1"]), "self_reference"]] as const) {
      const res = (await edit(set, { bundleItems: lines })) as Refusal;
      assert.deepEqual([res.error, res.fieldErrors?.bundleItems], ["invalid_input", [code]]);
    }
    // An item has no recipe.
    const res = (await edit(soap, { bundleItems: items([box, "1"]) })) as Refusal;
    assert.deepEqual([res.error, res.fieldErrors?.bundleItems], ["invalid_input", ["invalid"]]);
    assert.deepEqual(await recipe(), was);
    assert.equal((await staff(set)).name, "Step2A gift set");
    assert.equal(await audits(), before);
  });

  it("a recipe changed by a CSV import makes an open form stale, so the import is never overwritten", async () => {
    await as("ops");
    const file = (name: string, text: string) => {
      const f = new FormData();
      f.set("file", new File([text], name, { type: "text/csv" }));
      f.set("idempotencyKey", key("csv-recipe"));
      return f;
    };
    const seen = await stamp(set);
    const sku = (await staff(set)).sku;
    const done = ok(await catalog.commitCatalogImportAction(file("recipe.csv", ["sku,bundle_items", `${sku},SOAP-${RUN}:4|GBOX-${RUN}:1`].join("\n"))));
    assert.equal(done.status, "committed", JSON.stringify(done.rows));
    assert.deepEqual(await recipe(), ["GBOX:1", "SOAP:4"]);
    denied(await edit(set, { expectedUpdatedAt: seen, bundleItems: items([soap, "9"], [box, "1"]) }), "stale");
    assert.deepEqual(await recipe(), ["GBOX:1", "SOAP:4"]);
    ok(await edit(set, { bundleItems: items([soap, "2"], [box, "1"], [tape, "1"]) }));
  });

  it("a price that overflows with its extras is refused as input, not as a crash", async () => {
    await as("ops");
    const was = (await staff(soap)).costPrice;
    denied(await edit(soap, { purchaseCost: "9999999999", extraCosts: [{ label: "Shipping", basis: "percent", value: "8" }] }), "invalid_input");
    assert.equal((await staff(soap)).costPrice, was);
  });

  it("the cost of each item goes only to roles that may see costs, and only where a Product is built", async () => {
    await as("ops");
    const costs = (await catalogQueries.getProductDetail(set))!.bundleItems.map((b) => [b.sku.split("-")[0], b.costPrice]);
    assert.deepEqual(costs.sort(), [["GBOX", "12.0000"], ["SOAP", "111.0000"], ["TAPE", "0.0000"]]);
    const hit = async (purpose: "component" | "sell") => ok(await catalog.searchProductsAction({ q: `SOAP-${RUN}`, purpose }))[0];
    assert.equal((await hit("component")).costPrice, "111.0000");
    assert.deepEqual(costKeys(await hit("sell")), []);
    for (const who of ["warehouse", "sales", "viewer"]) {
      await as(who);
      assert.deepEqual(costKeys(await hit("component")), [], who);
      denied(await catalog.updateProductAction({ productId: set, expectedUpdatedAt: new Date().toISOString(), sku: "X", name: "X", bundleItems: items([soap, "1"]) }), "forbidden");
      denied((await catalog.getTenantDefaultExtraCosts()) as Refusal, "forbidden");
    }
  });
});

describe("Step 2A: documents", { concurrency: false }, () => {
  it("associated items are refused on orders, quotes, POS, price lists and marketplaces; services are sold", async () => {
    await as("admin");
    denied(await orders.createOrderAction(orderInput([[box, "1"]])), "item_type_not_allowed", "associated_item");
    const quote = (productId: string) => ({
      dealId: null, leadId: null, contactId: null, b2bAccountId: null, priceListId: null, warehouseId: wh, assignedUserId: null, taxProfileId: null, placeOfSupply: "27",
      buyer: { name: "Buyer", phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {}, expiresAt: null, internalNotes: null, buyerNotes: null,
      lines: [{ productId, quantity: "1", unitPrice: "500", description: null, hsnSac: null, taxCode: null }], idempotencyKey: key("quo"),
    }) as unknown as Parameters<typeof quotes.saveQuotationAction>[0];
    denied(await quotes.saveQuotationAction(quote(box)), "item_type_not_allowed", "associated_item");
    ok(await quotes.saveQuotationAction(quote(wrap)));
    const preview = ok(await quotes.previewQuotationAction(quote(set)));
    assert.equal(preview.margin?.lines[0]?.costPrice, "237.0000", "a draft shows the full cost");

    const registerId = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `S2-${RUN}`, name: "Step 2A till" })).registerId;
    ok(await pos.openPosSessionAction({ registerId, openingFloat: "0", idempotencyKey: key("open") }));
    const sale = (productId: string) => ({ registerId, customer: { name: null, phone: null, email: null, taxId: null }, placeOfSupply: null, notes: null, idempotencyKey: key("pos"),
      payments: [{ method: "cash", amount: "100", reference: null }], lines: [{ productId, quantity: "1", unitPrice: "100", description: null, hsnSac: null, taxCode: null }] }) as unknown as Parameters<typeof pos.posCheckoutAction>[0];
    denied(await pos.posCheckoutAction(sale(box)), "item_type_not_allowed", "associated_item");
    ok(await pos.posCheckoutAction(sale(wrap)));

    const priced = (productId: string) => ({ name: `L-${productId.slice(0, 8)}`, description: null, currency: "INR", items: [{ productId, minQty: "1", unitPrice: "10" }] });
    denied(await priceLists.savePriceListAction(priced(box)), "item_type_not_allowed", "associated_item");
    ok(await priceLists.savePriceListAction(priced(wrap)));

    let connectionId = (await marketplace.listChannelConnections()).find((c) => c.connectorId === "amazon_in" && c.mode === "sandbox")?.id;
    connectionId ??= ok(await integrations.createChannelConnectionAction({ connectorId: "amazon_in", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] })).connectionId;
    const listing = (productId: string, sku: string) => integrations.saveListingDraftAction({
      connectionId, productId, externalSku: sku, title: "Step 2A", sellingPrice: "10", mrp: "20", currency: "INR", attributes: { productType: "SHIRT", hsn: "6109" } } as Parameters<typeof integrations.saveListingDraftAction>[0]);
    denied(await listing(box, `GBOX-${RUN}`), "item_type_not_allowed", "associated_item");
    denied(await listing(wrap, `WRAP-${RUN}`), "item_type_not_allowed", "service_item");

    // A live listing holds the type; an order and a quotation do too.
    const plain = ok(await catalog.createProductAction({ sku: `PLAIN-${RUN}`, name: "Plain", sellingPrice: "10", purchaseCost: "5" })).productId;
    const { listingId } = ok(await listing(plain, `PLAIN-${RUN}`));
    ok(await integrations.publishListingAction({ listingId, idempotencyKey: key("pub") }));
    denied(await edit(plain, { itemKind: "associated" }), "item_type_locked", "live_listings");
    const open = ok(await catalog.createProductAction({ sku: `OPEN-${RUN}`, name: "Open", sellingPrice: "10", trackInventory: true })).productId;
    await receive(open, "2");
    denied(await edit(open, { itemKind: "service", trackInventory: false }), "item_type_locked", "stock");
    const orderId = await order([[open, "1"]]);
    denied(await edit(open, { itemKind: "associated" }), "item_type_locked", "open_orders");
    ok(await move(orderId, "cancelled"));
    ok(await edit(open, { itemKind: "associated" }));
    const after = await staff(open);
    assert.deepEqual([after.itemKind, after.isSellable], ["associated", false]);
  });

  it("a type change and an order placed at the same moment: one of them wins, never both", async () => {
    await as("admin");
    for (let i = 0; i < 4; i += 1) {
      const id = ok(await catalog.createProductAction({ sku: `RACE${i}-${RUN}`, name: "Race", sellingPrice: "10" })).productId;
      await receive(id, "1");
      const [changed, placed] = await Promise.all([edit(id, { itemKind: "associated" }), orders.createOrderAction(orderInput([[id, "1"]]))]);
      assert.notEqual(changed.ok, placed.ok, JSON.stringify([changed, placed]));
      if (!changed.ok) denied(changed, "item_type_locked", "open_orders");
      else denied(placed, "item_type_not_allowed", "associated_item");
    }
  });

  it("purchase orders: boxes and tape are bought, services are not; two receipts add the extras once", async () => {
    await as("ops");
    const supplierId = ok(await procurement.saveSupplierAction({ name: `Soap Works ${RUN}`, currency: "INR" } as Parameters<typeof procurement.saveSupplierAction>[0])).supplierId;
    const po = (lines: { productId: string; quantity: string; unitPrice: string }[]) => ({ idempotencyKey: key("po"), supplierId, warehouseId: wh, currency: "INR", lines }) as Parameters<typeof procurement.savePurchaseOrderAction>[0];
    denied(await procurement.savePurchaseOrderAction(po([{ productId: wrap, quantity: "1", unitPrice: "1" }])), "item_type_not_allowed", "service_item");
    const { purchaseOrderId } = ok(await procurement.savePurchaseOrderAction(po([
      { productId: soap, quantity: "20", unitPrice: "100" }, { productId: box, quantity: "2", unitPrice: "12" }, { productId: tape, quantity: "10", unitPrice: "0" }])));
    const [row] = await owner<{ at: string }[]>`select to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from public.purchase_orders where id = ${purchaseOrderId}`;
    ok(await procurement.transitionPurchaseOrderAction({ purchaseOrderId, action: "send", expectedUpdatedAt: row.at } as Parameters<typeof procurement.transitionPurchaseOrderAction>[0]));
    await as("warehouse");
    const detail = await pq.getReceivingDetail(purchaseOrderId);
    assert.ok(detail);
    for (let i = 0; i < 2; i += 1) {
      const res = ok(await procurement.receivePurchaseOrderAction({
        purchaseOrderId, idempotencyKey: key("rcv"), lines: detail.lines.map((l) => ({ itemId: l.itemId, quantity: String(Number(l.remaining) / 2) })) }));
      assert.deepEqual(costKeys(res), []);
    }
    await as("ops");
    assert.equal((await staff(soap)).costPrice, "111.0000");
    assert.equal(await stock(box), 2);
    const value = await pq.getInventoryValuation({ q: `SOAP-${RUN}` });
    assert.match(JSON.stringify(value), /"100\.0000"/);
    assert.doesNotMatch(JSON.stringify(value), /111\.0000/);
    await receive(box, "-2", "adjustment");
  });

  it("no boxes: the set sells, is packed without scanning them, ships; the list reminds of them", async () => {
    await as("warehouse");
    assert.equal(await stock(box), 0);
    await as("ops");
    const orderId = await order([[set, "2"], [wrap, "1"]]);
    await as("warehouse");
    const { pickListId } = ok(await lists.createCombinedPickListAction({ warehouseId: wh, orderIds: [orderId], idempotencyKey: key("pick") }));
    const list = await pickQueries.getCombinedPickList(pickListId);
    assert.ok(list);
    assert.deepEqual(list.lines.map((l) => l.productId), [soap]);
    const reminder = [{ productId: box, sku: `GBOX-${RUN}`, name: "Step2A gift box", uom: "ea", quantityNeeded: "2" }, { productId: tape, sku: `TAPE-${RUN}`, name: "Step2A tape", uom: "ea", quantityNeeded: "2" }];
    assert.deepEqual(list.associatedItems, reminder);
    ok(await lists.closePickListAction({ pickListId, status: "completed" }));
    const { order: detail } = await pickQueries.getOrderPackingDetail(orderId);
    assert.ok(detail);
    assert.deepEqual([detail.requiredItems.map((i) => [i.productId, Number(i.requiredQty)]), detail.manualItems, detail.associatedItems, detail.blocked], [[[soap, 4]], [], reminder, null]);
    assert.deepEqual(costKeys([list, detail]), []);
    const scans = (id: string, quantity: string) => ({ orderId, expectedUpdatedAt: detail.updatedAt, scans: [{ productId: id, batchId: null, scannedQty: quantity }], idempotencyKey: key("scan") });
    denied(await packing.completeOrderPackingAction(scans(box, "2")), "pack_mismatch");
    ok(await packing.completeOrderPackingAction(scans(soap, "4")));
    ok(await move(orderId, "shipped"));
    assert.equal(await stock(box), 0);
    assert.equal(await taken(orderId), "2:0,2:0");
    // The service cannot come back to the shelf.
    const back = await rq.listReturnableLines(orderId);
    assert.deepEqual(back.map((l) => [l.sku, l.returnableQty]), [[`SOAP-${RUN}`, "4.0000"]]);
  });

  it("one box, two sales at the same moment: one takes it, neither waits or fails, never below zero; a void puts it back", async () => {
    await as("ops");
    for (let round = 0; round < 3; round += 1) {
      const left = await stock(box);
      if (left !== 1) await receive(box, String(1 - left), left < 1 ? "receipt" : "adjustment");
      const pair = [await order([[set, "2"]]), await order([[set, "2"]])];
      const bills = await Promise.all(pair.map((orderId) => invoices.issueInvoiceAction({ orderId, documentType: "tax_invoice", dueDate: null, overrideCredit: false, notes: null, idempotencyKey: key("inv") })));
      const ids = bills.map((b) => ok(b).invoiceId);
      assert.equal(await stock(box), 0);
      assert.deepEqual((await Promise.all(pair.map(taken))).sort(), ["2:0,2:0", "2:1,2:0"]);
      for (const invoiceId of ids) ok(await invoices.voidInvoiceAction({ invoiceId, reason: "test over", idempotencyKey: key("void") }));
      assert.equal(await stock(box), 1, "exactly what was taken");
    }
    const [low] = await owner<{ low: string }[]>`select min(balance_after)::text as low from public.stock_ledger where product_id = ${box} and bucket = 'available'`;
    assert.ok(Number(low.low) >= 0);
  });
});

describe("Step 2A: CSV", { concurrency: false }, () => {
  const upload = (text: string, idempotencyKey?: string) => {
    const f = new FormData();
    f.set("file", new File([text], "items.csv", { type: "text/csv" }));
    if (idempotencyKey) f.set("idempotencyKey", idempotencyKey);
    return f;
  };
  it("the four types import; an old file without the column still works; wrong types are explained", async () => {
    await as("ops");
    const file = ["sku,name,cost_price,selling_price,bundle_items,type", `CS-${RUN},Soap,100,150,,`, `CB-${RUN},Box,12,,,associated`, `CW-${RUN},Wrap,,49,,service`, `CP-${RUN},Set,,299,CS-${RUN}:2|CB-${RUN}:1,product`].join("\n");
    const plan = ok(await catalog.previewCatalogImportAction(upload(file)));
    assert.deepEqual([plan.status, plan.summary.create, plan.summary.errors], ["preview", 4, 0], JSON.stringify(plan.rows));
    assert.equal(ok(await catalog.commitCatalogImportAction(upload(file, key("csv")))).status, "committed");
    const rows = (await catalogQueries.listProducts({ q: RUN, pageSize: 100 })).rows.filter((r) => /^C[SBWP]-/.test(r.sku));
    assert.deepEqual(rows.map((r) => [r.sku.slice(0, 2), r.itemKind, r.isBundle, r.costVisible && r.costPrice]), [["CB", "associated", false, "12.0000"], ["CP", "goods", true, "212.0000"], ["CS", "goods", false, "100.0000"], ["CW", "service", false, null]]);
    const old = ["sku,name,selling_price,bundle_items", `CO-${RUN},Old set,99,CS-${RUN}:1`].join("\n");
    assert.equal(ok(await catalog.commitCatalogImportAction(upload(old, key("csv")))).summary.bundleCreate, 1);
    const wrong = ok(await catalog.previewCatalogImportAction(upload(["sku,name,selling_price,bundle_items,type", `CS-${RUN},,,,service`, `CX-${RUN},x,1,CB-${RUN}:1,`, `CY-${RUN},x,1,,widget`].join("\n"))));
    assert.deepEqual(wrong.rows.map((r) => r.errors[0]?.code), ["type_change", "selling_item_required", "invalid_type"]);
  });
  it("the sample file imports as it is, and the export carries the type; costs only for roles that see them", async () => {
    await as("ops");
    const sample = await (await sampleRoute.GET()).text();
    // The sample's stock-only row names a SKU that does not exist here.
    const mine = sample.replace(/^EXISTING-SKU-001/m, `SOAP-${RUN}`).replace(/(TSHIRT-BLK-M|MUG-CER-350|GIFT-BOX-S|SVC-GIFT-WRAP|COMBO-TEE-MUG)/g, `$1-${RUN}`);
    const plan = ok(await catalog.previewCatalogImportAction(upload(mine)));
    assert.equal(plan.summary.errors, 0, JSON.stringify(plan.rows.filter((r) => r.errors.length)));
    const csv = async (who: string) => {
      await as(who);
      const res = await exportRoute.GET(new Request(`http://localhost/catalog/export?q=${RUN}`));
      return res.status === 200 ? (await res.text()).split("\r\n") : null;
    };
    const full = await csv("ops");
    assert.ok(full);
    const header = full[0].split(",");
    assert.ok(header.includes("purchase_cost") && header.at(-1) === "type");
    const cell = (sku: string, name: string) => full.find((l) => l.startsWith(`${sku}-${RUN},`))!.split(",")[header.indexOf(name)];
    assert.deepEqual(["SET", "SOAP", "GBOX", "WRAP"].map((s) => cell(s, "type")), ["product", "selling", "associated", "service"]);
    assert.deepEqual([cell("SOAP", "purchase_cost"), cell("SOAP", "cost_price"), cell("SET", "cost_price")], ["100.0000", "111.0000", "237.0000"]);
    for (const who of ["warehouse", "sales", "viewer"]) {
      const seen = await csv(who);
      if (seen) assert.ok(!/cost|margin/.test(seen[0]), who);
    }
  });
});
