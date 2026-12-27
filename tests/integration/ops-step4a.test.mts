/**
 * Integration, Ops Step 4A: the default transport item, transport on saved orders, "same as goods" GST in GSTR-1 and the
 * e-way bill, Amazon shipping, "also save this GST on the item" and purchase tax rates. Real Supabase sessions; restores
 * Tenant #1's tax profile and archives the items it made.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.79" }) },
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

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for setup and for looking at rows; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 2, prepare: false });

const orders = await import("@/app/(dashboard)/orders/actions");
const imports = await import("@/app/(dashboard)/orders/import-actions");
const settings = await import("@/app/(dashboard)/settings/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const pos = await import("@/app/(dashboard)/pos/actions");
const invoices = await import("@/app/(dashboard)/invoices/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const quotes = await import("@/app/(dashboard)/quotations/actions");
const csvRoute = await import("@/app/(dashboard)/invoices/export/route");
const ewayRoute = await import("@/app/(dashboard)/invoices/[invoiceId]/eway-bill/route");
const { getInvoice, getOrder } = await import("@/lib/orders/queries");
const { getTaxRates, getTransportSettings } = await import("@/lib/tax/queries");
const { listWarehouses } = await import("@/lib/catalog/queries");
const { closeAnonymousPools } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Json = Record<string, unknown>;
type Result<T> = { ok: true; data: T } | { ok: false; error: string; detail?: string | null; fieldErrors?: Record<string, string[] | undefined> };
let profile: { id: string; config: Json };
let warehouse: { address: Json } | undefined;
let wh: string;
let registerId: string;
const items = new Map<string, string>();
const jars = new Map<string, typeof requestState.jar>();
const as = (user: string) => {
  requestState.jar = jars.get(user)!;
};
const key = (label: string) => `it-o4-${label}-${randomUUID()}`;
function ok<T>(r: Result<T>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.data;
}
const refused = (r: Result<unknown>, error: string, detail?: string) => {
  assert.ok(!r.ok, "expected a refusal");
  assert.equal(r.error, error, JSON.stringify(r));
  if (detail) assert.equal(r.detail, detail);
};
const audits = (id: string, action: string) =>
  owner<{ old_values: Json | null; new_values: Json | null; metadata: Json }[]>`
    select old_values, new_values, metadata from public.audit_logs where entity_id = ${id} and action = ${action} order by created_at`;
const itemCode = async (label: string) => (await owner<{ tax_code: string | null }[]>`select tax_code from public.products where id = ${items.get(label)!}`)[0]!.tax_code;
const config = async () => (await owner<{ config: Json }[]>`select config from public.tax_profiles where id = ${profile.id}`)[0]!.config;

const line = (label: string, unitPrice: string, extra: Json = {}) => ({ productId: items.get(label)!, quantity: "1", unitPrice, description: null, hsnSac: null, taxCode: null, ...extra });
const makeOrder = async (lines: ReturnType<typeof line>[], extra: Json = {}) => {
  const input = {
    channel: "manual", warehouseId: wh, b2bAccountId: null, paymentType: "prepaid", currency: "INR", taxProfileId: null, placeOfSupply: "27",
    customer: { name: `Van ${RUN}`, phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {}, slaDueAt: null, reverseCharge: false,
    notes: null, confirm: true, lines, idempotencyKey: key("ord"), ...extra,
  } as unknown as Parameters<typeof orders.createOrderAction>[0];
  return order(ok(await orders.createOrderAction(input)).orderId);
};
const order = async (id: string) => {
  const o = await getOrder(id);
  assert.ok(o);
  return o;
};
type Order = Awaited<ReturnType<typeof order>>;
type TransportInput = Parameters<typeof orders.setOrderTransportAction>[0];
const setTransport = (o: Order, extra: Partial<TransportInput> = {}) =>
  orders.setOrderTransportAction({ orderId: o.id, action: "set", amount: "100", expectedUpdatedAt: o.updatedAt, idempotencyKey: key("van"), ...extra });
const totals = (o: { subtotal: string | null; taxTotal: string | null; grandTotal: string | null }) => [o.subtotal, o.taxTotal, o.grandTotal].map(Number);
const issue = async (orderId: string) => {
  const { invoiceId } = ok(await invoices.issueInvoiceAction({ orderId, documentType: "tax_invoice", dueDate: null, overrideCredit: false, notes: null, idempotencyKey: key("inv") }));
  const invoice = await getInvoice(invoiceId);
  assert.ok(invoice);
  return invoice;
};

describe("ops step 4A: transport and GST (real sessions, real DB)", () => {
  before(async () => {
    for (const u of await devUsers.seedDevUsers()) if (u.key !== "newbie") jars.set(u.key, await signInJar(u.email, u.password));
    const [row] = await owner<{ id: string; config: Json }[]>`
      select id, config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default order by created_at limit 1`;
    assert.ok(row);
    profile = row;
    const rest = { ...profile.config };
    delete rest.defaultTransportProductId;
    await owner`update public.tax_profiles set config = ${owner.json({ ...rest, home_region: "27", prices_include_tax: false, default_rate: "18", rates: { GST5: "5", GST12: "12", GST40: "40" } } as never)} where id = ${profile.id}`;
    as("ops");
    wh = (await listWarehouses())[0]!.id;
    // The e-way bill refuses to leave a warehouse without an address, and the seed has none.
    [warehouse] = await owner<{ address: Json }[]>`select address from public.warehouses where id = ${wh}`;
    await owner`update public.warehouses set address = ${owner.json({ line1: "Plot 4, MIDC", city: "Mumbai", region: "MH", postal_code: "400093", country_code: "IN" })} where id = ${wh}`;
    for (const [label, code] of [["FIVE", "GST5"], ["SAVE", "GST5"], ["OLD", "OLDVAT"], ["BARE", null]] as const) {
      const [p] = await owner<{ id: string }[]>`
        insert into public.products (tenant_id, sku, name, selling_price, hsn_sac, tax_code)
        values (${TENANT_ONE}, ${`O4-${RUN}-${label}`}, ${`Step 4 ${label}`}, 100, '6109', ${code}) returning id`;
      items.set(label, p!.id);
      ok(await inventory.adjustStockAction({ warehouseId: wh, productId: p!.id, bucket: "available", movementType: "receipt", quantityDelta: "200", idempotencyKey: key("stk") }));
    }
    registerId = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `O4-${RUN}`, name: "Step 4 till" })).registerId;
    ok(await pos.openPosSessionAction({ registerId, openingFloat: "100", idempotencyKey: key("open") }));
  });
  after(async () => {
    if (profile) await owner`update public.tax_profiles set config = ${owner.json(profile.config as never)} where id = ${profile.id}`;
    if (warehouse) await owner`update public.warehouses set address = ${owner.json(warehouse.address as never)} where id = ${wh}`;
    // Sold items cannot be deleted; without a code they raise no banner, and archived services leave the pickers.
    await owner`update public.products set tax_code = null where id = any(${[...items.values()]})`;
    await owner`update public.products set deleted_at = now() where id = any(${[...items.values()]}) and item_kind = 'service'`;
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
    await owner.end();
  });

  it("settings: one click makes the item once, the rates and the choice never overwrite each other", async () => {
    as("ops");
    const start = (await getTransportSettings())!;
    assert.equal(start.defaultService, null);
    const noItem = await setTransport(await makeOrder([line("FIVE", "100")]));
    refused(noItem, "document_state", "transport_not_configured");
    for (const user of ["sales", "viewer", "warehouse"]) {
      as(user);
      refused(await settings.createDefaultTransportServiceAction({ expectedUpdatedAt: start.updatedAt }), "forbidden");
      refused(await settings.saveTransportSettingsAction({ productId: null, expectedUpdatedAt: start.updatedAt }), "forbidden");
    }
    as("ops");
    const clicks = await Promise.all([1, 2].map(() => settings.createDefaultTransportServiceAction({ expectedUpdatedAt: start.updatedAt })));
    const made = ok(clicks.find((r) => r.ok)!);
    refused(clicks.find((r) => !r.ok)!, "stale");
    items.set("VAN", made.productId);
    const now = (await getTransportSettings())!;
    const { id, name, hsnSac, isTransportService, serviceTaxMode, sellingPrice } = now.defaultService!;
    assert.deepEqual([id, name, hsnSac, isTransportService, serviceTaxMode, Number(sellingPrice)], [made.productId, "Transport charge", "9965", true, "same_as_goods", 0]);
    assert.match(made.sku, /^SRV-TRANSPORT(-\d+)?$/);
    assert.equal(now.updatedAt, made.updatedAt);
    assert.equal((await audits(made.productId, "catalog.product_created")).length, 1);
    const logged = (await audits(profile.id, "tax_profile.updated")).at(-1)!;
    assert.deepEqual([logged.old_values, logged.new_values], [{ default_transport_item: "" }, { default_transport_item: made.sku }]);
    assert.equal(ok(await settings.createDefaultTransportServiceAction({ expectedUpdatedAt: made.updatedAt })).productId, made.productId, "a second click later uses the same item");

    as("admin");
    const rates = (await getTaxRates())!;
    refused(await settings.updateTaxRatesAction({ expectedUpdatedAt: start.updatedAt, defaultRate: "18", codes: [] }), "stale");
    const saved = ok(await settings.updateTaxRatesAction({ expectedUpdatedAt: rates.updatedAt, defaultRate: "18", codes: rates.codes.map(({ code, rate }) => ({ code, rate })) }));
    assert.equal((await config()).defaultTransportProductId, made.productId, "saving the rates keeps the choice");
    const cleared = ok(await settings.saveTransportSettingsAction({ productId: null, expectedUpdatedAt: saved.updatedAt }));
    assert.deepEqual([(await config()).defaultTransportProductId, (await config()).rates], [undefined, { GST5: "5", GST12: "12", GST40: "40" }]);
    refused(await settings.saveTransportSettingsAction({ productId: items.get("FIVE")!, expectedUpdatedAt: cleared.updatedAt }), "item_type_not_allowed", "service_required");
    refused(await settings.saveTransportSettingsAction({ productId: randomUUID(), expectedUpdatedAt: cleared.updatedAt }), "not_found");
    ok(await settings.saveTransportSettingsAction({ productId: made.productId, expectedUpdatedAt: cleared.updatedAt }));
  });

  it("saved order: add, double click, stale tab, change, remove; one audit row each", async () => {
    as("ops");
    let o = await makeOrder([line("FIVE", "1000")]);
    const click = { idempotencyKey: key("twice") };
    const both = (await Promise.all([setTransport(o, click), setTransport(o, click)])).map((r) => ok(r));
    assert.deepEqual(both.map((r) => r.replayed).sort(), [false, true]);
    refused(await setTransport(o), "stale");
    o = await order(o.id);
    assert.deepEqual(totals(o), [1100, 55, 1155]);
    const van = o.items[1]!;
    assert.deepEqual([van.hsnSac, van.taxCode, Number(van.taxRate), van.taxNote, van.itemKind, van.isTransportService, van.serviceTaxMode], ["9965", "GST5", 5, null, "service", true, "same_as_goods"]);
    assert.deepEqual([o.transportRateHint, o.taxToCheck], [null, false]);
    let logs = await audits(o.id, "order.transport_changed");
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0]!.old_values, { service: "", amount: "", tax_code: "", tax_rate: "", tax_amount: "", tax_total: "50.0000", grand_total: "1050.0000" });
    assert.deepEqual(logs[0]!.new_values, { service: "Transport charge", amount: "100.0000", tax_code: "GST5", tax_rate: "5.0000", tax_amount: "5.0000", tax_total: "55.0000", grand_total: "1155.0000" });

    refused(await setTransport(o), "document_state", "service_exists");
    refused(await setTransport(o, { lineNo: 2, amount: "100" }), "document_state", "service_unchanged");
    refused(await setTransport(o, { lineNo: 1 }), "document_state", "not_a_service");
    refused(await setTransport(o, { lineNo: 2, amount: "-1" }), "invalid_input");
    refused(await setTransport(o, { lineNo: 2, amount: "1.005" }), "invalid_input");
    refused(await setTransport(o, { lineNo: 2, taxCode: "NOPE" }), "invalid_input", "unknown_tax_code");
    refused(await setTransport(o, { productId: items.get("FIVE")! }), "item_type_not_allowed", "service_required");
    for (const user of ["sales", "viewer", "warehouse"]) {
      as(user);
      refused(await setTransport(o, { lineNo: 2, amount: "1" }), "forbidden");
    }
    as("ops");

    // The goods' GST changes: the transport line stays and says so, until someone decides.
    ok(await orders.overrideOrderLineTaxAction({ orderId: o.id, lineNo: 1, taxCode: "GST40", expectedUpdatedAt: o.updatedAt, idempotencyKey: key("ovr") }));
    o = await order(o.id);
    assert.deepEqual([Number(o.transportRateHint!.savedRate), Number(o.transportRateHint!.goodsRate), o.transportRateHint!.goodsTaxCode, o.transportRateHint!.lineNo], [5, 40, "GST40", 2]);
    assert.deepEqual([o.taxToCheck, o.items[0]!.taxNote!.reason], [false, null]);
    ok(await setTransport(o, { lineNo: 2, amount: "200" }));
    o = await order(o.id);
    assert.deepEqual([totals(o), Number(o.items[1]!.taxRate)], [[1200, 410, 1610], 5], "a new amount keeps the saved rate");
    ok(await setTransport(o, { lineNo: 2, amount: "200", taxCode: null }));
    o = await order(o.id);
    assert.deepEqual([totals(o), o.transportRateHint], [[1200, 480, 1680], null]);
    ok(await setTransport(o, { lineNo: 2, amount: "200", taxCode: "gst5", reason: "Agreed" }));
    o = await order(o.id);
    assert.deepEqual([totals(o), o.transportRateHint, o.items[1]!.taxNote], [[1200, 410, 1610], null, { kind: "override", reason: "Agreed", checkedAt: null }], "chosen on purpose");
    ok(await orders.setOrderTransportAction({ orderId: o.id, action: "remove", lineNo: 2, expectedUpdatedAt: o.updatedAt, idempotencyKey: key("rm") }));
    o = await order(o.id);
    assert.deepEqual([totals(o), o.items.length], [[1000, 400, 1400], 1]);
    logs = await audits(o.id, "order.transport_changed");
    assert.deepEqual([logs.length, logs[3]!.metadata.reason, logs[4]!.new_values!.amount], [5, "Agreed", ""], "refusals log nothing");
  });

  it("an invoice or a courier stops it; voiding opens it again and leaves the voided invoice alone", async () => {
    as("ops");
    let o = await makeOrder([line("FIVE", "1000"), line("VAN", "100")]);
    const invoice = await issue(o.id);
    o = await order(o.id);
    refused(await setTransport(o, { lineNo: 2, amount: "50" }), "document_state", "order_invoiced");
    ok(await invoices.voidInvoiceAction({ invoiceId: invoice.id, reason: "Wrong transport", idempotencyKey: key("void") }));
    o = await order(o.id);
    ok(await orders.setOrderTransportAction({ orderId: o.id, action: "remove", lineNo: 2, expectedUpdatedAt: o.updatedAt, idempotencyKey: key("rm") }));
    const voided = (await getInvoice(invoice.id))!;
    assert.deepEqual([voided.status, totals(voided), voided.items], ["void", [1100, 55, 1155], invoice.items]);

    o = await order(o.id);
    const [s] = await owner<{ id: string }[]>`
      insert into public.shipments (tenant_id, order_id, awb, carrier, status, route, provider, warehouse_id, payment_mode, currency)
      values (${TENANT_ONE}, ${o.id}, ${`O4${RUN}`}, 'Van', 'created', 'manual', 'manual_transport', ${wh}, 'prepaid', 'INR') returning id`;
    refused(await setTransport(o), "document_state", "order_shipped");
    await owner`update public.shipments set status = 'cancelled' where id = ${s!.id}`;
    ok(await setTransport(o));
  });

  it("GSTR-1 and the e-way bill add up with the SAC line", async () => {
    as("ops");
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const hsn = async () => {
      const res = await csvRoute.GET(new Request(`http://local/invoices/export?kind=gstr1_hsn_b2b&from=${day(-1)}&to=${day(1)}`));
      assert.equal(res.status, 200);
      const rows = (await res.text()).trim().split("\r\n").slice(1).map((r) => r.split(","));
      return (code: string) => (rows.find((r) => r[0] === code && Number(r[5]) === 5) ?? []).map((v, i) => (i >= 3 ? Number(v) : v));
    };
    const before = await hsn();
    const o = await makeOrder([line("FIVE", "600", { quantity: "100" }), line("VAN", "1000")], {
      placeOfSupply: "29", customer: { name: `Kaveri ${RUN}`, phone: null, email: null, taxId: "29AAGCB7383J1Z4" },
      shippingAddress: { line1: "12 Residency Road", city: "Bengaluru", region: "KA", postalCode: "560025", countryCode: "IN" },
    });
    assert.deepEqual(totals(o), [61000, 3050, 64050]);
    const invoice = await issue(o.id);
    const after = await hsn();
    const grew = (code: string, col: number) => Math.round((Number(after(code)[col]) - Number(before(code)[col] ?? 0)) * 100) / 100;
    assert.deepEqual([3, 4, 6, 7].map((c) => grew("9965", c)), [0, 1050, 1000, 50], "quantity, value, taxable, IGST");
    assert.deepEqual([3, 4, 6, 7].map((c) => grew("6109", c)), [100, 63000, 60000, 3000]);
    assert.equal(after("9965")[2], "NA");

    ok(
      await invoices.updateEwayBillDetailsAction({
        invoiceId: invoice.id, transportMode: "road", distanceKm: 980, vehicleNumber: "MH12AB1234", vehicleType: "regular", transporterId: null, transporterName: null,
        transporterDocNo: null, transporterDocDate: null, ewayBillNo: null, ewayBillGeneratedAt: null,
      } as unknown as Parameters<typeof invoices.updateEwayBillDetailsAction>[0])
    );
    const res = await ewayRoute.GET(new Request("http://local/eway"), { params: Promise.resolve({ invoiceId: invoice.id }) });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const bill = (JSON.parse(text).billLists as Json[])[0]!;
    assert.deepEqual([bill.totalValue, bill.igstValue, bill.totInvValue, bill.mainHsnCode], [61000, 3050, 64050, 6109]);
    assert.deepEqual((bill.itemList as Json[]).map((i) => [i.hsnCode, i.taxableAmount]), [[6109, 60000], [9965, 1000]]);
  });

  it("Amazon: the shipping price becomes a transport line, or a warning that says where to set one up", async () => {
    as("ops");
    const H = "order-id,order-item-id,purchase-date,recipient-name,sku,quantity-purchased,currency,item-price,shipping-price,ship-promotion-discount,ship-address-1,ship-city,ship-state,ship-postal-code,ship-country";
    const row = (ref: string, n: number, price: string, ship: string, off = "") => `${ref},${n},2026-12-01T10:00:00+00:00,Asha,O4-${RUN}-FIVE,1,INR,${price},${ship},${off},1 Rd,Pune,Maharashtra,411001,IN`;
    const upload = (tag: string, extra: Record<string, string> = {}) => {
      const fd = new FormData();
      fd.set("file", new File([[H, row(`O4-${RUN}-${tag}1`, 1, "1050", "84"), row(`O4-${RUN}-${tag}1`, 2, "1050", "31", "10"), row(`O4-${RUN}-${tag}2`, 3, "105", "0")].join("\n")], "orders.csv", { type: "text/csv" }));
      for (const [k, v] of Object.entries({ preset: "amazon", warehouseId: wh, confirmOnImport: "true", ...extra })) fd.set(k, v);
      return fd;
    };
    const preview = ok(await imports.previewOrderImportAction(upload("A")));
    assert.deepEqual(preview.errors, []);
    assert.deepEqual(preview.orders.map((o) => [o.shippingFee, Number(o.grandTotal)]), [["105", 2205], [null, 105]]);
    const done = ok(await imports.commitOrderImportAction(upload("A", { idempotencyKey: key("amz") })));
    assert.equal(done.status, "committed", JSON.stringify(done));
    const o = await order(done.created[0]!.orderId);
    assert.deepEqual([totals(o), o.pricesIncludeTax], [[2100, 105, 2205], true]);
    const van = o.items.at(-1)!;
    assert.deepEqual([van.productId, van.hsnSac, van.taxCode, Number(van.unitPrice), Number(van.taxableValue)], [items.get("VAN"), "9965", "GST5", 105, 100]);
    assert.equal((await order(done.created[1]!.orderId)).items.length, 1);

    const set = (await getTransportSettings())!;
    const cleared = ok(await settings.saveTransportSettingsAction({ productId: null, expectedUpdatedAt: set.updatedAt }));
    const without = ok(await imports.previewOrderImportAction(upload("B")));
    assert.deepEqual([without.errors, without.warnings.filter((w) => w.field === "shipping_fee").map((w) => w.code), Number(without.orders[0]!.grandTotal)], [[], ["shipping_service_missing"], 2100]);
    ok(await settings.saveTransportSettingsAction({ productId: items.get("VAN")!, expectedUpdatedAt: cleared.updatedAt }));
  });

  it("GST is saved on the item only when ticked, in the same transaction, by whoever may edit items", async () => {
    as("ops");
    const saves = async () => (await audits(items.get("SAVE")!, "catalog.product_updated")).length;
    const tick = { saveTaxCodeOnItem: true };
    await makeOrder([line("SAVE", "100", { taxCode: "GST12" })]);
    assert.deepEqual([await itemCode("SAVE"), await saves()], ["GST5", 0], "not ticked");
    const input = { taxCode: "gst12", ...tick };
    let o = await makeOrder([line("SAVE", "100", input)]);
    assert.deepEqual([await itemCode("SAVE"), await saves()], ["GST12", 1]);
    const [log] = await audits(items.get("SAVE")!, "catalog.product_updated");
    assert.deepEqual([log!.old_values, log!.new_values], [{ tax_code: "GST5" }, { tax_code: "GST12" }]);
    await makeOrder([line("SAVE", "100", input)]);
    assert.equal(await saves(), 1, "already that code");

    // Saved order, with the double click logged once.
    const change = { orderId: o.id, lineNo: 1, taxCode: "GST40", ...tick, expectedUpdatedAt: o.updatedAt, idempotencyKey: key("ovr") };
    ok(await orders.overrideOrderLineTaxAction(change));
    ok(await orders.overrideOrderLineTaxAction(change));
    assert.deepEqual([await itemCode("SAVE"), await saves()], ["GST40", 2]);

    // POS.
    const sale = (lines: ReturnType<typeof line>[], amount: string) =>
      ({
        registerId, lines, payments: [{ method: "upi", amount, reference: null }], customer: { name: null, phone: null, email: null, taxId: null }, placeOfSupply: null, notes: null,
        idempotencyKey: key("pos"),
      }) as unknown as Parameters<typeof pos.posCheckoutAction>[0];
    ok(await pos.posCheckoutAction(sale([line("SAVE", "100", { taxCode: "GST5", ...tick })], "105")));
    assert.deepEqual([await itemCode("SAVE"), await saves()], ["GST5", 3]);

    // Quotation.
    const draft = (lines: ReturnType<typeof line>[], extra: Json = {}) =>
      ({
        dealId: null, leadId: null, contactId: null, b2bAccountId: null, priceListId: null, warehouseId: wh, assignedUserId: null, taxProfileId: null, placeOfSupply: "27",
        buyer: { name: "Buyer Co", phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {}, expiresAt: null, internalNotes: null, buyerNotes: null, lines,
        idempotencyKey: key("q"), ...extra,
      }) as unknown as Parameters<typeof quotes.saveQuotationAction>[0];
    ok(await quotes.saveQuotationAction(draft([line("SAVE", "100", { taxCode: "GST12", ...tick })])));
    assert.deepEqual([await itemCode("SAVE"), await saves()], ["GST12", 4]);

    // A bill that fails saves nothing; two codes for one item are a mistake; a typed-in line has no item.
    refused(await pos.posCheckoutAction(sale([line("SAVE", "100", { taxCode: "GST40", ...tick })], "1")), "payment_mismatch");
    const short = await quotes.saveQuotationAction(draft([line("SAVE", "100", { taxCode: "GST5", ...tick }), line("SAVE", "100", { taxCode: "GST40", ...tick })]));
    assert.ok(!short.ok && short.fieldErrors?.lines?.[0] === "tax_code_conflict", JSON.stringify(short));
    refused(await quotes.saveQuotationAction(draft([line("SAVE", "100", tick)])), "invalid_input");
    assert.deepEqual([await itemCode("SAVE"), await saves()], ["GST12", 4]);

    // A sales rep: types the transport price at the till and on a quote, changes no GST and no item.
    as("sales");
    const sold = ok(await pos.posCheckoutAction(sale([line("FIVE", "100"), line("VAN", "40")], "147")));
    assert.equal(Number(sold.grandTotal), 147);
    refused(await pos.posCheckoutAction(sale([line("FIVE", "90")], "94.5")), "price_override");
    refused(await pos.posCheckoutAction(sale([line("FIVE", "100", { taxCode: "GST12", ...tick })], "112")), "forbidden");
    const preview = ok(
      await orders.previewDocumentAction({ surface: "pos", registerId, b2bAccountId: null, taxProfileId: null, placeOfSupply: null, reverseCharge: false, lines: [line("FIVE", "100"), line("VAN", "40")] } as Parameters<typeof orders.previewDocumentAction>[0])
    );
    assert.equal(Number(preview.grandTotal), 147);
    const quote = ok(await quotes.saveQuotationAction(draft([line("FIVE", "1000"), line("VAN", "100")], { discount: { type: "percent", value: "10" } })));
    assert.equal(quote.requiresMarginApproval, false);
    const lines = await owner<{ discount: number; tax: number }[]>`
      select discount::float8 as discount, tax_rate::float8 as tax from public.quotation_items where quotation_id = ${quote.quotationId} order by line_no`;
    assert.deepEqual([...lines], [{ discount: 100, tax: 5 }, { discount: 0, tax: 5 }], "the discount leaves transport alone");
    refused(await quotes.saveQuotationAction(draft([line("VAN", "100", { taxCode: "GST12" })])), "forbidden");
    refused(await quotes.saveQuotationAction(draft([line("VAN", "100", { taxCode: "GST12", ...tick })])), "forbidden");
    assert.equal(await itemCode("FIVE"), "GST5");

    // Transport on a saved order can save its code too.
    as("ops");
    o = await makeOrder([line("FIVE", "100")]);
    ok(await setTransport(o, { taxCode: "GST12", ...tick }));
    assert.equal(await itemCode("VAN"), "GST12");
  });

  it("purchases start with the item's own rate, else the default rate; other searches do not carry it", async () => {
    as("ops");
    const find = async (label: string, purpose: "purchase" | "sell") => {
      const hits = ok(await catalog.searchProductsAction({ q: `O4-${RUN}-${label}`, purpose }));
      return hits.find((h) => h.id === items.get(label))!;
    };
    assert.deepEqual([(await find("FIVE", "purchase")).defaultTaxRate, (await find("OLD", "purchase")).defaultTaxRate, (await find("BARE", "purchase")).defaultTaxRate], ["5", "18", "18"]);
    assert.equal("defaultTaxRate" in (await find("FIVE", "sell")), false);
    assert.equal(ok(await catalog.lookupProductAction({ code: `O4-${RUN}-FIVE`, purpose: "purchase" }))!.defaultTaxRate, "5");
  });
});
