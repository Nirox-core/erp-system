/**
 * Integration: Phase 6 couriers, dispatch, webhooks, NDR / RTO and public tracking against the local
 * stack with real Supabase sessions, real `withTenant()` transactions, the restricted sync_worker and
 * audit_writer logins, and private Storage. Only Next's request plumbing is stubbed.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { connectAuthenticator, createAuthUser, RedirectSignal, requestState, signInJar } from "./helpers.mts";

let clientIp = "203.0.113.60";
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

const { getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const logistics = await import("@/app/(dashboard)/logistics/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const lq = await import("@/lib/logistics/queries");
const orderQueries = await import("@/lib/orders/queries");
const catalogQueries = await import("@/lib/catalog/queries");
const marketplace = await import("@/lib/marketplace/queries");
const { getPublicTracking } = await import("@/lib/logistics/public-tracking");
const { runCourierWorker } = await import("@/lib/sync/courier-worker");
const webhook = await import("@/app/api/webhooks/courier/[connectionId]/route");
const documentRoute = await import("@/app/(dashboard)/logistics/shipments/[shipmentId]/[document]/route");
const manifestRoute = await import("@/app/(dashboard)/logistics/manifests/[manifestId]/pdf/route");
const { signWebhook, WEBHOOK_SIGNATURE_HEADER } = await import("@/adapters/courier/webhook");
const { createSandboxAdapter } = await import("@/adapters/courier/sandbox").then((m) => ({
  createSandboxAdapter: (id: string) => new m.SandboxCourierAdapter("delhivery", "b2c_express", "IN", id),
}));
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
let creds: Map<string, { email: string; password: string }>;
const jars = new Map<string, typeof requestState.jar>();

async function as(key: string): Promise<void> {
  let jar = jars.get(key);
  if (!jar) {
    const c = creds.get(key);
    assert.ok(c, `user ${key}`);
    jar = await signInJar(c.email, c.password);
    jars.set(key, jar);
  }
  requestState.jar = jar;
}

const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it6-${label}-${randomUUID().slice(0, 18)}`;
const BUYER = { name: "Zed Secretbuyer", phone: "+919812345678", email: "zed.secret@buyer.test" };
const STREET = "77 Confidential Lane";
const COST = "73.19";

function ok<T>(res: { ok: true; data: T } | { ok: false; error: string }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return (res as { ok: true; data: T }).data;
}
function done(res: { ok: boolean }): void {
  assert.equal(res.ok, true, JSON.stringify(res));
}
function denied(res: { ok: boolean; error?: string }, error: string): void {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, error, JSON.stringify(res));
}

let wh: string;
let product: { id: string; sku: string };
let channelId: string;
let b2cId: string;
let b2bId: string;
let manualId: string;
let webhookSecret: string;
let slug: string;
let main: { orderId: string; shipmentId: string; awb: string; itemId: string };
const ruleIds: string[] = [];

async function connection(id: string) {
  const found = (await lq.listCourierConnections()).find((c) => c.id === id);
  assert.ok(found, `courier connection ${id}`);
  return found;
}

async function ensureCourier(provider: "delhivery" | "manual_transport" | "shiprocket" | "dtdc", profile: "b2c_express" | "b2b_surface", mode: "sandbox" | "live", credentials?: Record<string, string>) {
  const existing = (await lq.listCourierConnections()).find((c) => c.provider === provider && c.profile === profile && c.sandbox === (mode === "sandbox"));
  if (existing) {
    if (existing.status !== "disconnected") return existing.id;
    ok(await logistics.rotateCourierCredentialsAction({ connectionId: existing.id, expectedUpdatedAt: existing.updatedAt, credentials: credentials ?? {} }));
    return existing.id;
  }
  return ok(
    await logistics.createCourierConnectionAction({
      provider,
      profile,
      region: "IN",
      mode,
      displayName: `IT ${provider} ${profile}`,
      pickupWarehouseId: null,
      credentials,
    })
  ).connectionId;
}

async function createOrder(postalCode: string, paymentType: "prepaid" | "cod" = "prepaid", quantity = "2") {
  const res = await orders.createOrderAction({
    channel: "manual",
    warehouseId: wh,
    b2bAccountId: null,
    paymentType,
    customer: { ...BUYER, taxId: null },
    billingAddress: {},
    shippingAddress: { line1: STREET, city: "Pune", region: "27", postalCode, countryCode: "IN" },
    slaDueAt: null,
    taxProfileId: null,
    placeOfSupply: "27",
    notes: "internal-note-do-not-leak",
    confirm: true,
    lines: [{ productId: product.id, quantity, description: null, hsnSac: null, taxCode: null }],
    idempotencyKey: key("ord"),
  });
  const { orderId } = ok(res);
  const detail = await orderQueries.getOrder(orderId);
  assert.ok(detail);
  return { orderId, itemId: detail.items[0]!.id, detail };
}

const box = (weight = "1", contents: { orderItemId: string; quantity: string }[] = []) => ({ weight, length: "30", width: "20", height: "10", contents });

function book(orderId: string, over: Record<string, unknown> = {}) {
  return logistics.createShipmentAction({
    orderId,
    boxes: [box()],
    weightUnit: "kg",
    dimensionUnit: "cm",
    labelFormat: "thermal_4x6",
    courierConnectionId: b2cId,
    serviceCode: "dlv_express",
    manual: null,
    ewayBillNumber: null,
    ewayBillValidUntil: null,
    idempotencyKey: key("shp"),
    ...over,
  });
}

async function runCouriers() {
  return ok(await logistics.runSandboxCourierAction());
}

async function detail(shipmentId: string) {
  const d = await lq.getShipmentDetail(shipmentId);
  assert.ok(d, "shipment detail");
  return d;
}

async function balances(): Promise<{ available: number; damaged: number }> {
  const [row] = await admin<{ available: string; damaged: string }[]>`
    select available::text as available, damaged::text as damaged from public.stock_balances where product_id = ${product.id} and warehouse_id = ${wh}`;
  return { available: Number(row!.available), damaged: Number(row!.damaged) };
}

function post(connectionId: string, body: string, signature: string) {
  return webhook.POST(
    new Request(`http://localhost/api/webhooks/courier/${connectionId}`, {
      method: "POST",
      headers: { [WEBHOOK_SIGNATURE_HEADER]: signature, "content-type": "application/json" },
      body,
    }),
    { params: Promise.resolve({ connectionId }) }
  );
}
const now = () => Math.floor(Date.now() / 1000);
async function scan(awb: string, status: string, eventId: string, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ events: [{ awb, status, event_at: new Date().toISOString(), event_id: eventId, ...extra }] });
  const res = await post(b2cId, body, signWebhook(webhookSecret, body, now()));
  assert.equal(res.status, 200);
  return (await res.json()) as { applied: number; duplicate: number };
}

describe("phase 6 logistics (real sessions, real DB)", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    wh = (await catalogQueries.listWarehouses())[0]!.id;
    slug = (await admin<{ slug: string }[]>`select slug from public.tenants where id = ${TENANT_ONE}`)[0]!.slug;

    const sku = `L6-${RUN}`;
    product = { sku, id: ok(await catalog.createProductAction({ sku, name: "Logistics Tee", hsnSac: "6109", sellingPrice: "399", mrp: "499", costPrice: COST })).productId };
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: product.id, bucket: "available", movementType: "receipt", quantityDelta: "100", idempotencyKey: key("stk") }));

    const existing = (await marketplace.listChannelConnections()).find((c) => c.connectorId === "amazon_in" && c.mode === "sandbox");
    if (existing) {
      channelId = existing.id;
      ok(await integrations.updateChannelConnectionAction({ connectionId: channelId, bufferStock: 0, maxListingQty: null, stockWarehouseIds: [wh] }));
    } else {
      channelId = ok(await integrations.createChannelConnectionAction({ connectorId: "amazon_in", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] })).connectionId;
    }
    // The sandbox connection is shared with earlier files: their outage and out-of-stock SKUs would otherwise
    // end up in this file's mock order fetch. Only the SKU mapped below may be picked.
    await admin`delete from public.sku_mappings where tenant_id = ${TENANT_ONE} and channel_connection_id = ${channelId}`;
    const listingId = ok(
      await integrations.saveListingDraftAction({
        connectionId: channelId,
        productId: product.id,
        externalSku: sku,
        title: "Logistics Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109", brand: "Loom Co" },
      })
    ).listingId;
    ok(await integrations.publishListingAction({ listingId, idempotencyKey: key("pub") }));
    ok(await integrations.runSandboxSyncAction());
    ok(await integrations.runSandboxSyncAction());
  });

  after(async () => {
    await as("admin");
    // Leave no rule behind that would steer a later run.
    for (const rule of await lq.listShippingRules()) {
      if (ruleIds.includes(rule.id)) await logistics.deleteShippingRuleAction({ ruleId: rule.id, expectedUpdatedAt: rule.updatedAt });
    }
    await admin.end();
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
  });

  it("connects B2C and B2B profiles, masks keys, rotates once-only secrets with redacted audit, fails closed live", async () => {
    await as("admin");
    b2cId = await ensureCourier("delhivery", "b2c_express", "sandbox");
    b2bId = await ensureCourier("delhivery", "b2b_surface", "sandbox");
    manualId = await ensureCourier("manual_transport", "b2b_surface", "live");

    const token = `tok-${RUN}-SECRETVALUE1234`;
    const liveId = await ensureCourier("shiprocket", "b2c_express", "live", { email: "ship@it.test", password: token });
    const live = await connection(liveId);
    assert.ok(live.secrets?.credentialsSet);
    assert.ok(!JSON.stringify(live).includes(token), "masked read");
    const rotated = `tok-${RUN}-ROTATEDVALUE9876`;
    ok(await logistics.rotateCourierCredentialsAction({ connectionId: liveId, expectedUpdatedAt: live.updatedAt, credentials: { email: "ship@it.test", password: rotated } }));
    denied(await logistics.rotateCourierCredentialsAction({ connectionId: liveId, expectedUpdatedAt: live.updatedAt, credentials: { email: "a@b.co", password: "x" } }), "stale");

    // Live carriers are not enabled: the worker marks the account errored and calls nothing.
    delete process.env.COURIER_LIVE_ENABLED;
    await runCourierWorker({ tenantId: TENANT_ONE, sandboxOnly: false, limit: 50 });
    const failed = await connection(liveId);
    assert.equal(failed.status, "error");
    assert.equal(failed.lastErrorCode, "courier_live_not_enabled");

    const hook = ok(await logistics.rotateCourierWebhookSecretAction({ connectionId: b2cId, expectedUpdatedAt: (await connection(b2cId)).updatedAt }));
    webhookSecret = hook.secret;
    assert.match(webhookSecret, /^whsec_/);
    assert.ok(!JSON.stringify(await lq.listCourierConnections()).includes(webhookSecret), "shown once only");

    const audit = await admin<{ row: string }[]>`
      select row_to_json(a)::text as row from public.audit_logs a where a.tenant_id = ${TENANT_ONE} and a.entity_id in (${liveId}, ${b2cId})`;
    assert.ok(audit.length >= 3);
    for (const secret of [token, rotated, webhookSecret]) assert.ok(audit.every((a) => !a.row.includes(secret)), "redacted audit");

    ok(await logistics.disconnectCourierAction({ connectionId: liveId, expectedUpdatedAt: (await connection(liveId)).updatedAt }));
  });

  it("serviceability triggers and rate shopping, with no amounts for warehouse staff", async () => {
    const adapter = createSandboxAdapter(b2cId);
    const check = async (postalCode: string) => {
      const res = await adapter.checkServiceability({ origin: { postalCode: "411001", countryCode: "IN" }, destination: { postalCode, countryCode: "IN" } });
      assert.ok(res.ok);
      return res.data;
    };
    assert.equal((await check("411000")).serviceable, false);
    assert.equal((await check("411999")).cod, false);
    assert.equal((await check("411888")).reversePickup, false);

    await as("admin");
    const nowhere = await createOrder("411000");
    const none = ok(await logistics.shopRatesAction({ orderId: nowhere.orderId, boxes: [box()], weightUnit: "kg", dimensionUnit: "cm" }));
    assert.equal(none.options.length, 0);
    const cod = await createOrder("411999", "cod");
    const noCod = ok(await logistics.shopRatesAction({ orderId: cod.orderId, boxes: [box()], weightUnit: "kg", dimensionUnit: "cm" }));
    assert.equal(noCod.options.length, 0);

    const fine = await createOrder("411001");
    const input = { orderId: fine.orderId, boxes: [box()], weightUnit: "kg" as const, dimensionUnit: "cm" as const };
    const manager = ok(await logistics.shopRatesAction(input));
    assert.ok(manager.options.length > 0 && manager.options.every((o) => o.amount !== null));
    await as("warehouse");
    const blind = ok(await logistics.shopRatesAction(input));
    assert.ok(blind.options.length > 0);
    assert.ok(blind.options.every((o) => o.amount === null && o.codFee === null));
    assert.ok(blind.options.some((o) => o.cheapest));
  });

  it("allocates by shipping rule and books a multi-box B2B shipment with an E-Way bill", async () => {
    await as("admin");
    const rule = ok(
      await logistics.saveShippingRuleAction({
        ruleId: null,
        name: `IT rule ${RUN}`,
        priority: 1,
        isActive: true,
        courierConnectionId: b2bId,
        serviceCode: "dlv_ltl",
        conditions: { channels: ["manual"], minWeightKg: "5" },
      })
    );
    ruleIds.push(rule.ruleId);
    const order = await createOrder("411001", "prepaid", "4");
    const shipment = ok(
      await book(order.orderId, {
        courierConnectionId: null,
        serviceCode: null,
        boxes: [box("6", [{ orderItemId: order.itemId, quantity: "2" }]), box("7", [{ orderItemId: order.itemId, quantity: "2" }])],
        ewayBillNumber: "123456789012",
        ewayBillValidUntil: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      })
    );
    await runCouriers();
    const d = await detail(shipment.shipmentId);
    assert.equal(d.status, "created");
    assert.equal(d.serviceName, "Delhivery B2B LTL");
    assert.equal(d.boxes.length, 2);
    assert.ok(d.boxes.every((b) => b.childAwb));
    assert.equal(d.ewayBillNumber, "123456789012");

    // Label: a redirect to a short-lived signed URL that serves a PDF. Packing slip: rendered here.
    const get = (document: string) => documentRoute.GET(new Request("http://localhost/x"), { params: Promise.resolve({ shipmentId: shipment.shipmentId, document }) });
    const label = await get("label");
    assert.equal(label.status, 302);
    const file = await fetch(label.headers.get("location")!);
    assert.equal(file.status, 200);
    assert.equal((await file.text()).slice(0, 4), "%PDF");
    const slip = await get("packing-slip");
    assert.equal(slip.status, 200);
    assert.equal((await slip.text()).slice(0, 4), "%PDF");

    const manifest = ok(await logistics.createManifestAction({ shipmentIds: [shipment.shipmentId], idempotencyKey: key("mf") }));
    const pdf = await manifestRoute.GET(new Request("http://localhost/x"), { params: Promise.resolve({ manifestId: manifest.manifestId }) });
    assert.ok([200, 302].includes(pdf.status), `manifest ${pdf.status}`);
    // Each opened document is logged once, with its number and nothing about the buyer. A refused one is not.
    assert.equal((await get("nothing")).status, 404);
    const opened = await admin<{ entity_type: string; type: string; reference: string; all: string }[]>`
      select entity_type, metadata->>'document_type' as type, metadata->>'reference' as reference, row_to_json(a)::text as all from public.audit_logs a
      where action = 'document.opened' and entity_id in (${shipment.shipmentId}, ${manifest.manifestId}) order by created_at`;
    assert.deepEqual(opened.map((r) => [r.entity_type, r.type]), [["shipment", "shipping_label"], ["shipment", "packing_slip"], ["pickup_manifest", "manifest"]]);
    assert.equal(opened[0]!.reference, d.awb);
    for (const r of opened) assert.ok(!r.all.includes(BUYER.name) && !r.all.includes(STREET) && !r.all.includes("token="), r.all);
    ok(await logistics.handoverManifestAction({ manifestId: manifest.manifestId, idempotencyKey: key("ho") }));
    assert.equal((await detail(shipment.shipmentId)).status, "picked_up");
  });

  it("local transport: freight is refused for cost-blind staff, the label renders without a carrier", async () => {
    await as("admin");
    const order = await createOrder("411001");
    const manual = { transporterName: "City Carriers", vehicleNumber: "MH12AB1234", lrNumber: `LR-${RUN}`, freight: "450" };
    await as("warehouse");
    denied(await book(order.orderId, { courierConnectionId: manualId, serviceCode: null, manual }), "invalid_input");
    const shipment = ok(await book(order.orderId, { courierConnectionId: manualId, serviceCode: null, manual: { ...manual, freight: null } }));
    const label = await documentRoute.GET(new Request("http://localhost/x"), { params: Promise.resolve({ shipmentId: shipment.shipmentId, document: "label" }) });
    assert.equal(label.status, 200);
    assert.equal(label.headers.get("content-type"), "application/pdf");
  });

  it("marketplace-managed orders refuse a courier; self-ship writes fulfilment back to the channel", async () => {
    await as("admin");
    ok(await orders.fetchChannelOrdersAction({ connectionId: channelId, jobType: "order_fetch", idempotencyKey: key("fetch") }));
    ok(await integrations.runSandboxSyncAction());
    ok(await integrations.runSandboxSyncAction());
    const [found] = await admin<{ id: string }[]>`
      select o.id from public.orders o where o.tenant_id = ${TENANT_ONE} and o.channel_connection_id = ${channelId} and o.status = 'confirmed'
        and not o.stock_short and o.deleted_at is null
        and not exists (select 1 from public.shipments s where s.order_id = o.id and s.status not in ('cancelled', 'failed'))
      order by o.created_at desc limit 1`;
    assert.ok(found, "a confirmed sandbox marketplace order");

    denied(await book(found.id), "shipping_route");
    const before = await orderQueries.getOrder(found.id);
    assert.equal(before!.shippingMode, null);
    done(await logistics.setOrderShippingModeAction({ orderId: found.id, mode: "self_ship", expectedUpdatedAt: before!.updatedAt }));
    // The persisted choice is what the drawer reads after a reload.
    assert.equal((await orderQueries.getOrder(found.id))!.shippingMode, "self_ship");

    const shipment = ok(await book(found.id, { courierConnectionId: manualId, serviceCode: null, manual: { transporterName: "Self van", vehicleNumber: null, lrNumber: null, freight: null } }));
    ok(await logistics.recordShipmentEventAction({ shipmentId: shipment.shipmentId, status: "picked_up", location: null, reasonCode: null, idempotencyKey: key("ev") }));
    const [queued] = await admin<{ n: number }[]>`
      select count(*)::int as n from public.sync_jobs where order_id = ${found.id} and job_type = 'fulfillment_update'`;
    assert.equal(queued!.n, 1);
    ok(await integrations.runSandboxSyncAction());
    const [job] = await admin<{ status: string }[]>`select status from public.sync_jobs where order_id = ${found.id} and job_type = 'fulfillment_update'`;
    assert.equal(job!.status, "succeeded");
  });

  it("signed webhooks move milestones and open NDR; forged and stale deliveries are refused and coalesced", async () => {
    await as("admin");
    const order = await createOrder("411001");
    const shipment = ok(await book(order.orderId));
    await runCouriers();
    const d = await detail(shipment.shipmentId);
    assert.ok(d.awb);
    main = { orderId: order.orderId, shipmentId: shipment.shipmentId, awb: d.awb, itemId: order.itemId };

    assert.equal((await scan(main.awb, "picked_up", `${RUN}-1`)).applied, 1);
    assert.equal((await scan(main.awb, "picked_up", `${RUN}-1`)).duplicate, 1);
    await scan(main.awb, "in_transit", `${RUN}-2`, { location: "Pune Hub" });
    await scan(main.awb, "ndr", `${RUN}-3`, { reason_code: "customer_unavailable", description: `Could not reach ${BUYER.name}` });
    const after = await detail(main.shipmentId);
    assert.equal(after.status, "ndr");
    assert.equal(after.ndr[0]!.status, "open");

    const body = JSON.stringify({ events: [{ awb: main.awb, status: "delivered", event_at: new Date().toISOString() }] });
    clientIp = "198.51.100.77";
    assert.equal((await post(b2cId, body, signWebhook("whsec_wrong_wrong_wrong_wrong_wrong_wrong", body, now()))).status, 401);
    assert.equal((await post(b2cId, body, signWebhook(webhookSecret, body, now() - 3600))).status, 401);
    assert.equal((await post(randomUUID(), body, signWebhook(webhookSecret, body, now()))).status, 401);
    clientIp = "203.0.113.60";
    assert.equal((await detail(main.shipmentId)).status, "ndr");
    const refused = await admin<{ n: number }[]>`
      select count(*)::int as n from public.audit_logs where entity_id = ${b2cId} and status = 'denied' and actor_type = 'webhook'
        and created_at > now() - interval '1 minute'`;
    assert.equal(refused[0]!.n, 1, "repeat refusals coalesce into one row");
  });

  it("NDR reattempt and RTO confirmation, then an atomic split receive that cannot over-receive", async () => {
    await as("warehouse");
    const open = (await lq.listNdrCases({})).rows.find((c) => c.shipmentId === main.shipmentId)!;
    denied(await logistics.submitNdrAction({ caseId: open.id, expectedUpdatedAt: open.updatedAt, action: "reattempt", phone: null, addressLine: null, note: null, idempotencyKey: key("ndr") }), "forbidden");

    await as("ops");
    ok(await logistics.submitNdrAction({ caseId: open.id, expectedUpdatedAt: open.updatedAt, action: "reattempt", phone: null, addressLine: null, note: null, idempotencyKey: key("ndr") }));
    await runCouriers();
    assert.equal((await detail(main.shipmentId)).status, "out_for_delivery");
    await scan(main.awb, "ndr", `${RUN}-4`, { reason_code: "refused" });
    const again = (await lq.listNdrCases({ status: "open" })).rows.find((c) => c.shipmentId === main.shipmentId)!;
    assert.ok(again, "case reopened");
    ok(await logistics.submitNdrAction({ caseId: again.id, expectedUpdatedAt: again.updatedAt, action: "confirm_rto", phone: null, addressLine: null, note: null, idempotencyKey: key("rto") }));
    await runCouriers();
    assert.equal((await detail(main.shipmentId)).status, "rto_in_transit");

    await as("warehouse");
    const candidate = await lq.getRtoCandidate(main.awb);
    assert.ok(candidate?.receivable);
    const receive = (availableQty: string, damagedQty: string, idempotencyKey: string) =>
      logistics.receiveRtoAction({ awb: main.awb, items: [{ orderItemId: main.itemId, availableQty, damagedQty }], closeShort: false, reason: null, creditNoteId: null, idempotencyKey });
    denied(await receive("2", "1", key("over")), "return_exceeds");
    const before = await balances();
    const goodKey = key("good");
    const first = ok(await receive("1", "0", goodKey));
    assert.equal(first.completed, false);
    ok(await receive("1", "0", goodKey)); // replay changes nothing
    denied(await receive("2", "0", key("over2")), "return_exceeds");
    assert.equal(ok(await receive("0", "1", key("bad"))).completed, true);
    const after = await balances();
    assert.equal(after.available, before.available + 1);
    assert.equal(after.damaged, before.damaged + 1);
    denied(await receive("1", "0", key("again")), "rto_state");
    const [push] = await admin<{ n: number }[]>`
      select count(*)::int as n from public.sync_jobs where tenant_id = ${TENANT_ONE} and job_type = 'inventory_push' and created_at > now() - interval '2 minutes'`;
    assert.ok(push!.n > 0, "restock queues a marketplace push");
  });

  it("public tracking leaks no buyer or cost data and expires 90 days after the end", async () => {
    clientIp = "192.0.2.10";
    const res = await getPublicTracking(slug, main.awb);
    assert.ok(res.ok, JSON.stringify(res));
    const json = JSON.stringify(res.tracking);
    for (const secret of [BUYER.name, BUYER.phone, "9812345678", BUYER.email, STREET, "411001", COST, "internal-note", "freight", "quoted", "cod_amount", TENANT_ONE]) {
      assert.ok(!json.includes(secret), `leaked ${secret}`);
    }
    assert.equal(res.tracking.destination.city, "Pu•••");
    assert.deepEqual(await getPublicTracking(slug, "SBXDLNOSUCHAWB1"), { ok: false, reason: "unavailable" });
    assert.deepEqual(await getPublicTracking("no-such-shop", main.awb), { ok: false, reason: "unavailable" });

    // The row trigger stamps updated_at, so age it with triggers off (owner connection only).
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update public.shipments set rto_received_at = now() - interval '91 days' where id = ${main.shipmentId}`;
    });
    assert.deepEqual(await getPublicTracking(slug, main.awb), { ok: false, reason: "unavailable" });
    // A later write to the row does not bring the link back.
    await admin`update public.shipments set last_error_code = null where id = ${main.shipmentId}`;
    assert.deepEqual(await getPublicTracking(slug, main.awb), { ok: false, reason: "unavailable" });
    clientIp = "203.0.113.60";
  });

  it("only managers record a return as delivered or revoke a tracking link; a revoked link is gone for good", async () => {
    await admin`update public.shipments set rto_received_at = now() where id = ${main.shipmentId}`;
    assert.ok((await getPublicTracking(slug, main.awb)).ok, "the link works before it is revoked");
    await as("warehouse");
    denied(await logistics.recordShipmentEventAction({ shipmentId: main.shipmentId, status: "rto_delivered", location: null, reasonCode: null, idempotencyKey: key("wh-rto") }), "forbidden");
    denied(await logistics.revokeTrackingLinkAction({ shipmentId: main.shipmentId }), "forbidden");
    await as("admin");
    assert.ok((await detail(main.shipmentId)).trackingPath);
    assert.equal(ok(await logistics.revokeTrackingLinkAction({ shipmentId: main.shipmentId })).replayed, false);
    assert.equal(ok(await logistics.revokeTrackingLinkAction({ shipmentId: main.shipmentId })).replayed, true);
    denied(await logistics.revokeTrackingLinkAction({ shipmentId: randomUUID() }), "not_found");
    assert.deepEqual(await getPublicTracking(slug, main.awb), { ok: false, reason: "unavailable" });
    const after = await detail(main.shipmentId);
    assert.deepEqual([after.trackingPath, after.trackingRevoked], [null, true]);
    const [log] = await admin<{ n: number }[]>`
      select count(*)::int as n from public.audit_logs where action = 'shipment.tracking_link_revoked' and entity_id = ${main.shipmentId}`;
    assert.equal(log!.n, 1);
  });

  it("denies sales_rep, viewer, cost-blind staff and another tenant", async () => {
    await as("warehouse");
    const connections = await lq.listCourierConnections();
    assert.ok(connections.every((c) => c.secrets === null && c.accountRef === null));
    assert.equal((await detail(main.shipmentId)).freight, null);
    const b2c = connections.find((c) => c.id === b2cId)!;
    denied(await logistics.rotateCourierWebhookSecretAction({ connectionId: b2cId, expectedUpdatedAt: b2c.updatedAt }), "forbidden");
    denied(await logistics.cancelShipmentAction({ shipmentId: main.shipmentId, expectedUpdatedAt: new Date().toISOString(), reason: "x", idempotencyKey: key("cx") }), "forbidden");

    const order = await (async () => {
      await as("admin");
      return createOrder("411001");
    })();
    for (const role of ["sales", "viewer"]) {
      await as(role);
      denied(await book(order.orderId), "forbidden");
      denied(await logistics.runSandboxCourierAction(), "forbidden");
      denied(await logistics.receiveRtoAction({ awb: main.awb, items: [], closeShort: true, reason: "x", creditNoteId: null, idempotencyKey: key("v") }), "forbidden");
      await assert.rejects(lq.listDispatchQueue({}));
      await assert.rejects(lq.listCourierConnections());
      await assert.rejects(lq.listNdrCases({}));
      await assert.rejects(lq.listManifests({}));
      await assert.rejects(lq.listShippingRules());
      await assert.rejects(lq.getRtoCandidate(main.awb));
    }

    const email = `it6-b-${RUN.toLowerCase()}@tenantb.test`;
    const password = `Pw-${randomUUID()}`;
    await createAuthUser(email, password);
    const tenantB = randomUUID();
    await admin`insert into public.tenants (id, slug, name, country_code, base_currency) values (${tenantB}, ${`it6-b-${RUN.toLowerCase()}`}, 'IT6 B', 'IN', 'INR')`;
    await admin`insert into public.subscriptions (tenant_id, plan_id, status) select ${tenantB}, plan_id, 'active' from public.subscriptions where tenant_id = ${TENANT_ONE}`;
    await admin`insert into public.tenant_memberships (tenant_id, user_id, role)
      select ${tenantB}, u.id, 'tenant_admin' from public.users u join auth.users a on a.id = u.auth_user_id where a.email = ${email}`;
    creds.set("tenantB", { email, password });
    await as("tenantB");
    await connectAuthenticator(requestState.jar, email);
    assert.equal(await lq.getShipmentDetail(main.shipmentId), null);
    assert.equal(await lq.getRtoCandidate(main.awb), null);
    denied(await book(order.orderId), "not_found");
    denied(await logistics.receiveRtoAction({ awb: main.awb, items: [], closeShort: true, reason: "x", creditNoteId: null, idempotencyKey: key("tb") }), "not_found");
  });
});
