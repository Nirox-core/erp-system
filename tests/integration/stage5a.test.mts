/**
 * Integration: Stage 5A with real Supabase sessions, withTenant() transactions, server actions and the real sync worker.
 * The sandbox adapter's methods are wrapped, never replaced, so the tests see exactly what each call would send.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import postgres from "postgres";

import type { InventoryPush, ListingInput } from "@/adapters/marketplace/types";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.85" }) },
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
const RUN = Date.now().toString(36).toUpperCase();
const TAG = `S5A-${RUN}`;

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for setup and for looking at rows; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 2, prepare: false });

const { SandboxMarketplaceAdapter } = await import("@/adapters/marketplace/sandbox");
const { buildFlipkartCreate, buildFlipkartUpdate } = await import("@/adapters/marketplace/live/flipkart");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const { listProducts, listWarehouses } = await import("@/lib/catalog/queries");
const { productListFiltersSchema } = await import("@/lib/catalog/schemas");
const marketplace = await import("@/lib/marketplace/queries");
const { listProductStores } = await import("@/lib/marketplace/store-queries");
const { closeAnonymousPools } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Result<T> = { ok: true; data: T } | { ok: false; error: string; detail?: string | null };
function ok<T>(r: Result<T>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.data;
}
const key = (label: string) => `it-5a-${label}-${randomUUID()}`;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const FLIPKART = { fsn: "TSHFSN1234567", hsn: "6109", procurementSlaDays: 2, shippingFeeLocal: "10", shippingFeeZonal: "30", shippingFeeNational: "50" };

let creds: Map<string, { email: string; password: string }>;
async function as(user: string): Promise<void> {
  const c = creds.get(user)!;
  requestState.jar = await signInJar(c.email, c.password);
}

let wh: string;
let connectionId: string;
/** Calls of the sandbox adapter for this run's SKUs. */
let calls: { method: string; sku: string; quantity: number | null | undefined; input: ListingInput | InventoryPush }[] = [];
const callsOf = (sku: string) => calls.filter((c) => c.sku === sku).map((c) => [c.method, c.quantity]);

for (const method of ["createListing", "updateListing", "pushInventory"] as const) {
  const original = SandboxMarketplaceAdapter.prototype[method] as (input: never) => Promise<unknown>;
  mock.method(SandboxMarketplaceAdapter.prototype, method, function (this: unknown, input: ListingInput | InventoryPush) {
    calls.push({ method, sku: input.externalSku, quantity: input.quantity, input });
    return original.call(this, input as never);
  } as never);
}

const run = async () => ok(await integrations.runSandboxSyncAction());
const listingOf = async (id: string) => {
  const listing = await marketplace.getChannelListing(id);
  assert.ok(listing);
  return listing;
};
async function product(label: string, extra: object = {}): Promise<{ id: string; sku: string }> {
  const sku = `${TAG}-${label}`;
  const input = { sku, name: `Stage 5A ${label}`, brand: "Acme", hsnSac: "6109", sellingPrice: "399", mrp: "499", ...extra };
  return { id: ok(await catalog.createProductAction(input as never)).productId, sku };
}
const stock = async (productId: string, quantity: string, batches?: object[]) =>
  ok(
    await inventory.adjustStockAction({
      warehouseId: wh, productId, bucket: "available", movementType: "receipt", quantityDelta: quantity, idempotencyKey: key("stk"), ...(batches && { batches }),
    } as never)
  );
const draft = async (p: { id: string; sku: string }, attributes: Record<string, unknown> = FLIPKART, extra: object = {}) =>
  ok(
    await integrations.saveListingDraftAction({
      connectionId, productId: p.id, externalSku: p.sku, title: "Stage 5A Tee", sellingPrice: "399", mrp: "499", currency: "INR", attributes, ...extra,
    } as never)
  ).listingId;
const publish = async (listingId: string) => ok(await integrations.publishListingAction({ listingId, idempotencyKey: key("pub") }));
const send = async (listingId: string) => ok(await integrations.queueListingUpdateAction({ listingId, idempotencyKey: key("upd") }));
const edit = async (listingId: string, change: object = {}) =>
  ok(
    await integrations.updateListingAction({
      listingId, title: "Stage 5A Tee", sellingPrice: "399", mrp: "499", currency: "INR", attributes: FLIPKART, ...change,
    } as never)
  );
const catalogSkus = async (listing: "listed" | "unlisted" | "nowhere") =>
  (await listProducts(productListFiltersSchema.parse({ q: TAG, pageSize: 100, listing, store: listing === "nowhere" ? undefined : `channel:${connectionId}` }))).rows.map((r) => r.sku);
const listingIds = async (status: "live" | "action_required") => (await marketplace.listChannelListings({ q: TAG, status })).rows.map((r) => r.id);
/** The one description of "refused": every surface has to agree. */
async function assertActionRequired(listingId: string, p: { id: string; sku: string }, code: string, message: RegExp): Promise<void> {
  const listing = await listingOf(listingId);
  assert.equal(listing.status, "rejected");
  assert.equal(listing.lastErrorCode, code);
  assert.match(listing.lastErrorMessage ?? "", message);
  assert.ok((await listingIds("action_required")).includes(listingId));
  assert.ok(!(await listingIds("live")).includes(listingId), "never under Live");
  assert.ok(!(await catalogSkus("listed")).includes(p.sku), "never counted as Listed");
  assert.ok((await catalogSkus("unlisted")).includes(p.sku));
  assert.ok((await catalogSkus("nowhere")).includes(p.sku));
  const store = (await listProductStores(p.id)).stores.find((s) => s.store.ref === `channel:${connectionId}`);
  assert.ok(store?.sync);
  assert.notEqual(store.sync.status, "live");
  assert.equal(store.sync.errorCode, code);
}

before(async () => {
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  await as("admin");
  wh = (await listWarehouses())[0]!.id;
  const existing = (await marketplace.listChannelConnections()).find((c) => c.connectorId === "flipkart" && c.mode === "sandbox");
  connectionId =
    existing?.id ??
    ok(await integrations.createChannelConnectionAction({ connectorId: "flipkart", region: "IN", mode: "sandbox", bufferStock: 2, stockWarehouseIds: [wh] })).connectionId;
  ok(await integrations.updateChannelConnectionAction({ connectionId, bufferStock: 2, maxListingQty: null, stockWarehouseIds: [wh] }));
});
beforeEach(() => {
  calls = [];
});
after(async () => {
  await owner.end();
  await closeAnonymousPools();
  await getClient().end({ timeout: 5 });
});

describe("bug 1: a Flipkart edit never sends stock 0", () => {
  it("publish sends the computed quantity; every kind of edit leaves stock out and the real quantity follows", async () => {
    const p = await product("EDIT");
    await stock(p.id, "10");
    const id = await draft(p);
    await publish(id);
    await run();
    assert.equal((await listingOf(id)).status, "live");
    assert.deepEqual(callsOf(p.sku), [["createListing", 8], ["pushInventory", 8]]);

    const changes = [
      { title: "New title" }, { sellingPrice: "349" }, { mrp: "599" }, { attributes: { ...FLIPKART, hsn: "6110" } },
      { attributes: { ...FLIPKART, procurementSlaDays: 5 } }, { attributes: { ...FLIPKART, shippingFeeLocal: "0" } },
    ];
    for (const change of changes) {
      calls = [];
      await edit(id, change);
      await send(id);
      await run();
      assert.deepEqual(callsOf(p.sku), [["updateListing", undefined], ["pushInventory", 8]], JSON.stringify(change));
      const sent = calls.find((c) => c.method === "updateListing")!.input as ListingInput;
      assert.doesNotMatch(JSON.stringify(buildFlipkartUpdate(sent).body), /inventory|locations/, "the live payload for the same job");
      const listing = await listingOf(id);
      assert.deepEqual([listing.status, listing.lastPushedQty], ["live", 8]);
    }
  });

  it("expired units are left out, and a combo uses its shared parts", async () => {
    const milk = await product("MILK", { trackExpiry: true, expiryWarningDays: 10 });
    await stock(milk.id, "12", [{ batchNumber: "OLD", expiryDate: day(-3), quantity: "3" }, { batchNumber: "NEW", expiryDate: day(60), quantity: "9" }]);
    const gift = await product("GIFT", { isBundle: true, bundleItems: [{ componentProductId: milk.id, quantity: "2" }] });
    // 9 sellable - buffer 2. Combos: floor(9 / 2) - buffer 2.
    for (const [p, expected] of [[milk, 7], [gift, 2]] as const) {
      const id = await draft(p);
      await publish(id);
      await run();
      const create = calls.find((c) => c.sku === p.sku && c.method === "createListing")!;
      const shown = (await listingOf(id)).lastPushedQty;
      assert.equal(create.quantity, shown, `${p.sku}: create and push agree`);
      assert.equal(create.quantity, expected, p.sku);
      const live = buildFlipkartCreate(create.input as ListingInput, { locationId: "L1" }).body as Record<string, { locations: { inventory: number }[] }>;
      assert.equal(live[p.sku]!.locations[0]!.inventory, expected);
      calls = [];
      await edit(id, { sellingPrice: "379" });
      await send(id);
      await run();
      assert.deepEqual(callsOf(p.sku), [["updateListing", undefined], ["pushInventory", expected]]);
    }
  });

  it("with stock sync off an edit sends no stock at all", async () => {
    const p = await product("NOSYNC");
    await stock(p.id, "10");
    const id = await draft(p);
    await publish(id);
    await run();
    const listing = await listingOf(id);
    ok(
      await integrations.saveSkuMappingAction({
        mappingId: listing.skuMappingId, connectionId, productId: p.id, externalSku: p.sku, externalListingId: listing.externalListingId,
        bufferStock: null, maxListingQty: null, inventorySyncEnabled: false,
      })
    );
    await run();
    calls = [];
    await edit(id, { sellingPrice: "349" });
    await send(id);
    await run();
    assert.deepEqual(callsOf(p.sku), [["updateListing", undefined]]);
  });

  it("an untracked SKU without a maximum is refused with a reason, not listed with 0", async () => {
    const p = await product("UNTRACKED", { trackInventory: false });
    const id = await draft(p);
    await publish(id);
    await run();
    assert.deepEqual(callsOf(p.sku), [["createListing", null]]);
    await assertActionRequired(id, p, "stock_quantity_unknown", /maximum listing quantity/);
  });
});

describe("bug 2: a refused listing never shows as Live", () => {
  it("refused publish -> Action required everywhere -> fixed -> Live", async () => {
    const p = await product("REJPUB", { hsnSac: null });
    await stock(p.id, "10");
    const id = await draft(p, { ...FLIPKART, hsn: null });
    await publish(id);
    await run();
    await assertActionRequired(id, p, "missing_hsn", /Missing HSN Code/);
    assert.equal((await listingOf(id)).externalListingId, null);
    assert.deepEqual(callsOf(p.sku).filter(([m]) => m === "pushInventory"), []);

    calls = [];
    await edit(id);
    await send(id); // Never went up, so "Send again" publishes.
    await run();
    const fixed = await listingOf(id);
    assert.deepEqual([fixed.status, fixed.lastErrorCode, fixed.lastErrorMessage, fixed.validationErrors], ["live", null, null, []]);
    assert.deepEqual(callsOf(p.sku), [["createListing", 8], ["pushInventory", 8]]);
    assert.ok((await catalogSkus("listed")).includes(p.sku));
  });

  it("a live listing whose edit is refused leaves Live, keeps the reason while it waits, and returns once accepted", async () => {
    const p = await product("REJUPD", { hsnSac: null });
    await stock(p.id, "10");
    const id = await draft(p);
    await publish(id);
    await run();
    const externalId = (await listingOf(id)).externalListingId;
    assert.ok((await catalogSkus("listed")).includes(p.sku));

    await edit(id, { attributes: { ...FLIPKART, hsn: null } });
    calls = [];
    await send(id);
    await run();
    await assertActionRequired(id, p, "missing_hsn", /Missing HSN Code/);
    assert.deepEqual(callsOf(p.sku), [["updateListing", undefined]], "a refused edit changes no stock");
    assert.equal((await listingOf(id)).externalListingId, externalId);

    await edit(id);
    await send(id);
    assert.equal((await listingOf(id)).status, "rejected", "queued again, not Live yet");
    calls = [];
    await run();
    const fixed = await listingOf(id);
    assert.deepEqual([fixed.status, fixed.lastErrorCode, fixed.externalListingId], ["live", null, externalId]);
    assert.deepEqual(callsOf(p.sku), [["updateListing", undefined], ["pushInventory", 8]], "sent as an edit, not created twice");
  });

  it("publishing a refused edit again through the wizard is an edit: no second create, no stock with sync off", async () => {
    const p = await product("WIZARD", { hsnSac: null });
    await stock(p.id, "10");
    const id = await draft(p);
    await publish(id);
    await run();
    const { skuMappingId, externalListingId } = await listingOf(id);
    ok(
      await integrations.saveSkuMappingAction({
        mappingId: skuMappingId, connectionId, productId: p.id, externalSku: p.sku, externalListingId, bufferStock: null, maxListingQty: null, inventorySyncEnabled: false,
      })
    );
    calls = [];
    await edit(id, { attributes: { ...FLIPKART, hsn: null } });
    await send(id);
    await run();
    assert.equal((await listingOf(id)).status, "rejected");
    // Still up at the marketplace: the row cannot be deleted either.
    assert.equal((await integrations.deleteListingAction({ listingId: id })).ok, false);
    assert.equal(await draft(p), id, "the wizard saves over the refused listing");
    await publish(id);
    await run();
    assert.equal((await listingOf(id)).status, "live");
    assert.deepEqual(callsOf(p.sku), [["updateListing", undefined], ["updateListing", undefined]]);
  });

  it("a marketplace that answers ok with a refusal inside is a refusal", async () => {
    const p = await product("OKREJ");
    await stock(p.id, "10");
    const id = await draft(p);
    await publish(id);
    await run();
    await send(id);
    const method = SandboxMarketplaceAdapter.prototype.updateListing;
    SandboxMarketplaceAdapter.prototype.updateListing = async (input) => ({
      ok: true, httpStatus: 200,
      data: { externalListingId: input.externalListingId, status: "rejected", issues: [{ code: "QC_FAILED", field: "images", message: "Image quality too low" }] },
    });
    try {
      await run();
    } finally {
      SandboxMarketplaceAdapter.prototype.updateListing = method;
    }
    await assertActionRequired(id, p, "QC_FAILED", /Image quality too low/);
  });

  it("only people who manage listings can send one again", async () => {
    const [{ id }] = await owner<{ id: string }[]>`
      select l.id from public.channel_listings l join public.products p on p.id = l.product_id where l.tenant_id = ${TENANT_ONE} and p.sku = ${`${TAG}-OKREJ`}`;
    await as("sales");
    const refused = await integrations.queueListingUpdateAction({ listingId: id, idempotencyKey: key("sales") });
    assert.equal(refused.ok, false);
    await as("admin");
    await send(id);
    await run();
    assert.equal((await listingOf(id)).status, "live");
  });
});
