/**
 * Integration, Ops Step 3A: upload, recrop, remembered store crop, print tracking, bulk print,
 * label_ready alerts, labelStatus filter, cross-tenant and role refusals. Synthetic PDFs only.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import { PDFDocument } from "pdf-lib";
import postgres from "postgres";

import { connectAuthenticator, createAuthUser, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.43" }) },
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

const { getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const labels = await import("@/app/(dashboard)/logistics/label-actions");
const download = await import("@/app/(dashboard)/logistics/labels/[orderId]/route");
const bulk = await import("@/app/(dashboard)/logistics/labels/bulk-print/route");
const { listOrders } = await import("@/lib/orders/queries");
const { listPackingQueue } = await import("@/lib/logistics/packing-queue");
const { PDFDocument: Pdf } = await import("pdf-lib");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as { seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]> };

const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
const jars = new Map<string, Awaited<ReturnType<typeof signInJar>>>();
let creds: Map<string, { email: string; password: string }>;
let wh: string;
let sku: string;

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
function denied(res: { ok: boolean; error?: string }, error: string): void {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, error);
}

async function samplePdf(mark: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawText(mark, { x: 24, y: 720, size: 14 });
  page.drawText("TAX INVOICE", { x: 310, y: 814, size: 12 });
  return doc.save();
}

function form(orderId: string, bytes: Uint8Array, preset = "amazon"): FormData {
  const data = new FormData();
  data.set("orderId", orderId);
  data.set("preset", preset);
  data.set("file", new File([bytes], "label.pdf", { type: "application/pdf" }));
  return data;
}

async function makeOrder(): Promise<string> {
  await as("ops");
  const id = ok(
    await orders.createOrderAction({
      channel: "manual",
      warehouseId: wh,
      b2bAccountId: null,
      paymentType: "prepaid",
      currency: "INR",
      taxProfileId: null,
      placeOfSupply: "27",
      customer: { name: `Step3A ${RUN}`, phone: null, email: null, taxId: null },
      billingAddress: { countryCode: "IN" },
      shippingAddress: { countryCode: "IN" },
      slaDueAt: null,
      reverseCharge: false,
      notes: null,
      confirm: true,
      idempotencyKey: `it3a-${randomUUID()}`,
      lines: [{ productId: sku, quantity: "2", unitPrice: "100", description: null, hsnSac: null, taxCode: null }],
    } as unknown as Parameters<typeof orders.createOrderAction>[0])
  ).orderId;
  await owner`update public.orders set channel = 'amazon' where id = ${id}`;
  return id;
}

before(async () => {
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  [{ id: wh }] = await owner<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at limit 1`;
  await as("ops");
  sku = ok(await catalog.createProductAction({ sku: `LBL-${RUN}`, name: "Step3A mug", sellingPrice: "100", purchaseCost: "40.00" })).productId;
  ok(await inventory.adjustStockAction({ warehouseId: wh, productId: sku, movementType: "receipt", quantityDelta: "40", idempotencyKey: `it3a-stk-${RUN}` }));
});
after(async () => {
  await owner.end();
  await closeAnonymousPools();
  await getClient().end({ timeout: 5 });
});

describe("Ops Step 3A packing labels", { concurrency: false }, () => {
  it("uploads, recrops from the stored original, remembers the store crop, and filters labelStatus", async () => {
    const orderId = await makeOrder();
    await as("warehouse");
    const uploaded = ok(await labels.uploadOrderLabelAction(form(orderId, await samplePdf("AMZ-A"), "amazon")));
    assert.equal(uploaded.status, "ready");
    const [row] = await owner<{ original_path: string; cropped_path: string; preset: string }[]>`
      select original_path, cropped_path, preset from public.order_labels where order_id = ${orderId}`;
    assert.equal(row.preset, "amazon");
    const recrop = ok(await labels.recropOrderLabelAction({ orderId, preset: "custom", cropBox: { pageIndex: 0, x: 0, y: 0, width: 1, height: 1 }, rememberStore: true }));
    assert.equal(recrop.cropBox.width, 1);
    const [after] = await owner<{ original_path: string; cropped_path: string; preset: string }[]>`
      select original_path, cropped_path, preset from public.order_labels where order_id = ${orderId}`;
    assert.equal(after.original_path, row.original_path);
    assert.notEqual(after.cropped_path, row.cropped_path);
    const [pref] = await owner<{ preset: string }[]>`select preset from public.store_label_crop_prefs where tenant_id = ${TENANT_ONE} and store_key = 'amazon'`;
    assert.equal(pref.preset, "custom");

    await as("admin");
    const ready = await listOrders({ labelStatus: "ready", q: `Step3A ${RUN}` });
    assert.ok(ready.rows.some((r) => r.id === orderId));
    const printedRes = await download.GET(new Request(`http://local/logistics/labels/${orderId}?kind=cropped`), { params: Promise.resolve({ orderId }) });
    assert.equal(printedRes.status, 200);
    assert.match(printedRes.headers.get("cache-control") ?? "", /no-store/);
    const pdf = new Uint8Array(await printedRes.arrayBuffer());
    const size = (await Pdf.load(pdf)).getPage(0).getSize();
    assert.equal(size.width, 288);
    assert.equal(size.height, 432);
    const printed = await listOrders({ labelStatus: "printed", q: `Step3A ${RUN}` });
    assert.ok(printed.rows.some((r) => r.id === orderId));
    const missing = await listOrders({ labelStatus: "missing", q: `Step3A ${RUN}` });
    assert.equal(missing.rows.some((r) => r.id === orderId), false);

    const alerts = await owner<{ event_type: string; deep_link: string; audience_roles: string[] }[]>`
      select event_type, deep_link, audience_roles from public.notifications
      where tenant_id = ${TENANT_ONE} and event_type = 'order.label_ready' and entity_id = ${orderId}`;
    assert.ok(alerts.length >= 1);
    assert.equal(alerts[0].deep_link, "/logistics/packing");
    assert.deepEqual([...alerts[0].audience_roles].sort(), ["operations_manager", "tenant_admin", "warehouse_staff"]);
  });

  it("bulk prints ready labels, reports skips, and refuses sales_rep, viewer and another tenant", async () => {
    const a = await makeOrder();
    const b = await makeOrder();
    await as("ops");
    ok(await labels.uploadOrderLabelAction(form(a, await samplePdf("AMZ-B"), "amazon")));
    const res = await bulk.POST(
      new Request("http://local/logistics/labels/bulk-print", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderIds: [a, b], mode: "labels_and_sheets" }),
      })
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-skipped-orders"), b);
    assert.equal((await Pdf.load(new Uint8Array(await res.arrayBuffer()))).getPageCount(), 2);

    for (const role of ["sales", "viewer"]) {
      await as(role);
      denied(await labels.uploadOrderLabelAction(form(a, await samplePdf("NO"), "amazon")), "forbidden");
      const refused = await download.GET(new Request(`http://local/logistics/labels/${a}?kind=cropped`), { params: Promise.resolve({ orderId: a }) });
      assert.equal(refused.status, 403);
    }

    const email = `it3a-b-${RUN.toLowerCase()}@tenantb.test`;
    const password = `Pw-${randomUUID()}`;
    await createAuthUser(email, password);
    const tenantB = randomUUID();
    await owner`insert into public.tenants (id, slug, name, country_code, base_currency) values (${tenantB}, ${`it3a-b-${RUN.toLowerCase()}`}, 'IT3A B', 'IN', 'INR')`;
    await owner`insert into public.subscriptions (tenant_id, plan_id, status) select ${tenantB}, plan_id, 'active' from public.subscriptions where tenant_id = ${TENANT_ONE}`;
    await owner`insert into public.tenant_memberships (tenant_id, user_id, role)
      select ${tenantB}, u.id, 'tenant_admin' from public.users u join auth.users a on a.id = u.auth_user_id where a.email = ${email}`;
    creds.set("tenantB", { email, password });
    await as("tenantB");
    await connectAuthenticator(requestState.jar, email);
    denied(await labels.uploadOrderLabelAction(form(a, await samplePdf("X"), "amazon")), "not_found");
    const cross = await download.GET(new Request(`http://local/logistics/labels/${a}?kind=cropped`), { params: Promise.resolve({ orderId: a }) });
    assert.equal(cross.status, 404);

    await as("warehouse");
    const queue = await listPackingQueue();
    assert.ok(queue.items.every((row) => !("grandTotal" in row) && !("costPrice" in row)));
  });
});
