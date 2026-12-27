/**
 * Integration: tax on order, quotation and POS lines (own code, default-rate fallback, manual override), the
 * "Check tax" list and GSTR-1 after a change. Real Supabase sessions; restores Tenant #1's tax profile.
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
const HOME_POS = "27";

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for setup and for looking at rows; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 2, prepare: false });

const orders = await import("@/app/(dashboard)/orders/actions");
const pos = await import("@/app/(dashboard)/pos/actions");
const invoices = await import("@/app/(dashboard)/invoices/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const quotes = await import("@/app/(dashboard)/quotations/actions");
const csvRoute = await import("@/app/(dashboard)/invoices/export/route");
const { getInvoice, getOrder, listOrders } = await import("@/lib/orders/queries");
const { getQuotation, listAssignees } = await import("@/lib/crm/queries");
const { getPublicQuote } = await import("@/lib/crm/public-quote");
const { listTaxProfileOptions, listWarehouses } = await import("@/lib/catalog/queries");
const { documentLineSchema } = await import("@/lib/orders/schemas");
const { closeAnonymousPools } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Config = Record<string, unknown>;
type Result<T> = { ok: true; data: T } | { ok: false; error: string; detail?: string | null };
let profile: { id: string; config: Config };
let wh: string;
let registerId: string;
const products = new Map<string, string>();
const jars = new Map<string, typeof requestState.jar>();
const as = (key: string) => {
  requestState.jar = jars.get(key)!;
};
const key = (label: string) => `it-dt-${label}-${randomUUID()}`;
function ok<T>(r: Result<T>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.data;
}
const refused = (r: Result<unknown>, error: string, detail?: string) => {
  assert.ok(!r.ok, "expected a refusal");
  assert.equal(r.error, error, JSON.stringify(r));
  if (detail) assert.equal(r.detail, detail);
};
const setRates = (rates: Record<string, string>) =>
  owner`update public.tax_profiles set config = ${owner.json({ ...profile.config, home_region: HOME_POS, prices_include_tax: false, default_rate: "18", rates } as never)} where id = ${profile.id}`;

const line = (label: string, extra: Record<string, unknown> = {}) => ({
  productId: products.get(label)!, quantity: "1", unitPrice: "100", description: null, hsnSac: null, taxCode: null, ...extra,
});
const change = (taxCode: string, taxReason = "Agreed with buyer") => ({ taxCode, taxReason });
type OrderInput = Parameters<typeof orders.createOrderAction>[0];
const orderInput = (lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) =>
  ({
    channel: "manual", warehouseId: wh, b2bAccountId: null, paymentType: "prepaid", currency: "INR", taxProfileId: null, placeOfSupply: HOME_POS,
    customer: { name: `Tax ${RUN}`, phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {}, slaDueAt: null, reverseCharge: false,
    notes: null, confirm: true, lines, idempotencyKey: key("ord"), ...extra,
  }) as unknown as OrderInput;
const makeOrder = async (lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) => {
  const { orderId } = ok(await orders.createOrderAction(orderInput(lines, extra)));
  return order(orderId);
};
const order = async (id: string) => {
  const o = await getOrder(id);
  assert.ok(o);
  return o;
};
type Order = Awaited<ReturnType<typeof order>>;
const override = (o: Order, lineNo: number, taxCode: string, extra: Record<string, unknown> = {}) =>
  orders.overrideOrderLineTaxAction({ orderId: o.id, lineNo, taxCode, reason: "Wrong code on product", expectedUpdatedAt: o.updatedAt, idempotencyKey: key("ovr"), ...extra });
const invoiceOf = async (orderId: string) => {
  const { invoiceId } = ok(
    await invoices.issueInvoiceAction({ orderId, documentType: "tax_invoice", dueDate: null, overrideCredit: false, notes: null, idempotencyKey: key("inv") })
  );
  const invoice = await getInvoice(invoiceId);
  assert.ok(invoice);
  return invoice;
};
/** code:rate:amount of each component of a line. */
const split = (l: { taxComponents: { code: string; rate: string; amount: string }[] | null }) =>
  l.taxComponents!.map((c) => `${c.code}:${Number(c.rate)}:${Number(c.amount)}`).join(",");
const notes = (parent: string) =>
  owner<{ line_no: number; kind: string; tax_code: string; rate: number; reason: string | null; checked: boolean }[]>`
    select line_no, kind, tax_code, rate_used::float8 as rate, reason, reviewed_at is not null as checked
    from public.document_tax_notes where ${parent}::uuid in (order_id, quotation_id) order by line_no, created_at`;
const audits = (id: string, action: string) =>
  owner<{ old_values: Config | null; new_values: Config | null; metadata: Config }[]>`
    select old_values, new_values, metadata from public.audit_logs where entity_id = ${id} and action = ${action} order by created_at`;

describe("tax on orders, quotations and POS (real sessions, real DB)", () => {
  before(async () => {
    for (const u of await devUsers.seedDevUsers()) if (u.key !== "newbie") jars.set(u.key, await signInJar(u.email, u.password));
    const [row] = await owner<{ id: string; config: Config }[]>`
      select id, config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default order by created_at limit 1`;
    assert.ok(row);
    profile = row;
    await setRates({ GST5: "5", GST12: "12" });
    as("ops");
    wh = (await listWarehouses())[0]!.id;
    for (const [label, code] of [["FIVE", "gst5"], ["OLD", "OLDVAT"]] as const) {
      const [p] = await owner<{ id: string }[]>`
        insert into public.products (tenant_id, sku, name, selling_price, hsn_sac, tax_code)
        values (${TENANT_ONE}, ${`DT-${RUN}-${label}`}, ${`Tax ${label}`}, 100, '6109', ${code}) returning id`;
      products.set(label, p!.id);
      ok(
        await inventory.adjustStockAction({
          warehouseId: wh, productId: p!.id, bucket: "available", movementType: "receipt", quantityDelta: "100", idempotencyKey: key("stk"),
        })
      );
    }
    registerId = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `DT-${RUN}`, name: "Tax till" })).registerId;
    ok(await pos.openPosSessionAction({ registerId, openingFloat: "100", idempotencyKey: key("open") }));
  });
  after(async () => {
    if (profile) await owner`update public.tax_profiles set config = ${owner.json(profile.config as never)} where id = ${profile.id}`;
    // Sold products cannot be deleted; without a code they do not raise the banner in the local app.
    await owner`update public.products set tax_code = null where id = any(${[...products.values()]})`;
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
    await owner.end();
  });

  it("scenario 1: a new rate changes new sales only, never an old order or issued invoice", async () => {
    as("ops");
    const o = await makeOrder([line("FIVE")]);
    assert.deepEqual([o.items[0]!.taxCode, Number(o.items[0]!.taxRate), split(o.items[0]!), o.items[0]!.taxNote], ["GST5", 5, "CGST:2.5:2.5,SGST:2.5:2.5", null]);
    assert.deepEqual([o.taxToCheck, o.taxState, o.uncheckedTaxNoteIds], [false, "editable", []]);
    const invoice = await invoiceOf(o.id);
    assert.deepEqual([invoice.items[0]!.taxCode, Number(invoice.taxTotal), invoice.supplyType], ["GST5", 5, "intra_state"]);
    await setRates({ GST5: "6", GST12: "12" });
    try {
      assert.equal((await order(o.id)).taxTotal, o.taxTotal);
      assert.deepEqual((await getInvoice(invoice.id))!.items, invoice.items);
      assert.equal(Number((await makeOrder([line("FIVE")])).taxTotal), 6);
    } finally {
      await setRates({ GST5: "5", GST12: "12" });
    }
  });

  it("scenario 2: an unknown code sells at the default rate, is listed once, and is checked without a recalculation", async () => {
    as("ops");
    const preview = ok(
      await orders.previewDocumentAction({
        surface: "order", registerId: null, b2bAccountId: null, taxProfileId: null, placeOfSupply: HOME_POS, reverseCharge: false, lines: [line("OLD"), line("FIVE")],
      } as Parameters<typeof orders.previewDocumentAction>[0])
    );
    assert.deepEqual(preview.lines.map((l) => [l.taxCode, Number(l.taxRate), l.taxFallback]), [["OLDVAT", 18, true], ["GST5", 5, false]]);

    const input = orderInput([line("OLD"), line("FIVE")]);
    const both = await Promise.all([orders.createOrderAction(input), orders.createOrderAction(input)]);
    const [a, b] = both.map((r) => ok(r));
    assert.equal(a!.orderId, b!.orderId);
    ok(await orders.createOrderAction(input));
    const id = a!.orderId;
    assert.deepEqual([...(await notes(id))], [{ line_no: 1, kind: "fallback", tax_code: "OLDVAT", rate: 18, reason: null, checked: false }], "a retry adds no note");
    const [created] = await audits(id, "order.created");
    assert.deepEqual(created!.metadata.tax_notes, [{ line_no: 1, kind: "fallback", tax_code: "OLDVAT", tax_rate: "18" }]);

    const listed = async () => {
      const list = await listOrders({ tax: "check", q: `Tax ${RUN}`, page: 1, pageSize: 100 });
      assert.ok(list.rows.every((r) => r.taxToCheck));
      return list.rows.some((r) => r.id === id);
    };
    assert.equal(await listed(), true);
    const o = await order(id);
    assert.deepEqual(o.items[0]!.taxNote, { kind: "fallback", reason: null, checkedAt: null });
    const mark = (noteIds = o.uncheckedTaxNoteIds) => orders.markOrderTaxCheckedAction({ orderId: id, noteIds });
    for (const role of ["sales", "viewer", "warehouse"]) {
      as(role);
      refused(await mark(), "forbidden");
    }
    as("warehouse");
    const blind = await order(id);
    assert.deepEqual([blind.taxToCheck, blind.uncheckedTaxNoteIds, blind.items[0]!.taxCode, blind.items[0]!.taxNote], [false, [], null, null]);
    assert.equal((await listOrders({ tax: "check", page: 1, pageSize: 100 })).total, 0);
    as("ops");
    refused(await mark([]), "invalid_input");
    assert.equal(ok(await mark([randomUUID()])).checked, 0, "a note of no order");
    // Two clicks: one check, one audit row.
    const checks = await Promise.all([mark(), mark()]);
    assert.deepEqual(checks.map((r) => ok(r).checked).sort(), [0, 1]);
    assert.equal((await audits(id, "order.tax_checked")).length, 1);
    assert.equal(await listed(), false);
    const seen = await order(id);
    assert.deepEqual([seen.updatedAt, seen.grandTotal, seen.items[0]!.taxRate], [o.updatedAt, o.grandTotal, o.items[0]!.taxRate], "the order itself is untouched");
    assert.ok(seen.items[0]!.taxNote!.checkedAt);

    // The code gets a rate: only the next sale uses it.
    await setRates({ GST5: "5", GST12: "12", oldvat: "12" });
    try {
      const next = await makeOrder([line("OLD")]);
      assert.deepEqual([Number(next.items[0]!.taxRate), next.taxToCheck], [12, false]);
      assert.equal(Number((await order(id)).items[0]!.taxRate), 18);
    } finally {
      await setRates({ GST5: "5", GST12: "12" });
    }
  });

  it("an override on a new order takes a code and maybe a reason, never a rate, and only from admin / operations", async () => {
    as("ops");
    const table = (await listTaxProfileOptions()).find((p) => p.isDefault)!.taxCodes;
    assert.deepEqual(table, { usesCodes: true, isGst: true, defaultRate: "18", codes: [{ code: "GST5", rate: "5" }, { code: "GST12", rate: "12" }] });
    const o = await makeOrder([line("FIVE", { ...change("gst12"), taxRate: "0" }), line("OLD", change("GST5"))]);
    assert.deepEqual(o.items.map((i) => [i.taxCode, Number(i.taxRate), i.taxNote?.reason]), [["GST12", 12, "Agreed with buyer"], ["GST5", 5, "Agreed with buyer"]]);
    assert.deepEqual([o.taxToCheck, o.uncheckedTaxNoteIds], [false, []], "a deliberate change needs no check");
    refused(await orders.createOrderAction(orderInput([line("FIVE", change("NOPE"))])), "invalid_input", "unknown_tax_code");
    const silent = await makeOrder([line("FIVE", { taxCode: "GST12" })]);
    assert.deepEqual([silent.items[0]!.taxNote, silent.taxToCheck], [{ kind: "override", reason: null, checkedAt: null }, false]);
    const [made] = await audits(silent.id, "order.created");
    assert.deepEqual(made!.metadata.tax_notes, [{ line_no: 1, kind: "override", tax_code: "GST12", tax_rate: "12", old_tax_code: "GST5", old_tax_rate: "5" }]);
    refused(await orders.createOrderAction(orderInput([line("FIVE", { taxReason: "Agreed" })])), "invalid_input");
    for (const role of ["sales", "viewer", "warehouse"]) {
      as(role);
      refused(await orders.createOrderAction(orderInput([line("FIVE", change("GST12"))])), "forbidden");
      refused(await override(o, 1, "GST5"), "forbidden");
    }
  });

  it("line input: a reason needs a code, a code needs no reason, and a rate from the browser is dropped", () => {
    const parse = (extra: Record<string, unknown>) =>
      documentLineSchema.safeParse({ productId: null, description: "Fee", unitPrice: "1", quantity: "1", hsnSac: null, taxCode: null, ...extra });
    const good = parse({ ...change("GST5"), taxRate: "0" });
    assert.ok(good.success && !("taxRate" in good.data));
    assert.equal(parse({ taxCode: "GST5" }).success, true);
    for (const bad of [{ taxReason: "Agreed" }, change("GST5", " a "), change("<b>")]) assert.equal(parse(bad).success, false, JSON.stringify(bad));
  });

  it("changing an order line keeps the GST split, the total and GSTR-1 right, and stops at the invoice", async () => {
    as("ops");
    const range = `from=${new Date(Date.now() - 864e5).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 864e5).toISOString().slice(0, 10)}`;
    const b2cs = async () => {
      const res = await csvRoute.GET(new Request(`http://local/invoices/export?kind=gstr1_b2cs&${range}`));
      assert.equal(res.status, 200);
      const rows = (await res.text()).trim().split("\r\n").slice(1).map((r) => r.split(","));
      return (state: string, rate: string) => Number(rows.find((r) => r[1]?.startsWith(state) && r[2] === rate)?.[4] ?? 0);
    };
    const before = await b2cs();

    // Sold to another state: IGST, and it stays IGST.
    let o = await makeOrder([line("OLD"), line("FIVE")], { placeOfSupply: "29" });
    assert.deepEqual(o.items.map(split), ["IGST:18:18", "IGST:5:5"]);
    refused(await override(o, 1, "NOPE"), "invalid_input", "unknown_tax_code");
    refused(await override(o, 2, "GST5"), "document_state", "tax_unchanged");
    refused(await override(o, 1, "GST12", { reason: "x" }), "invalid_input");
    refused(await override(o, 7, "GST12"), "not_found");
    const click = { idempotencyKey: key("twice") };
    const [first, again] = [ok(await override(o, 1, "GST12", click)), ok(await override(o, 1, "GST12", click))];
    assert.deepEqual([first.replayed, again.replayed], [false, true]);
    refused(await override(o, 1, "GST5"), "stale");
    o = await order(o.id);
    assert.deepEqual(o.items.map(split), ["IGST:12:12", "IGST:5:5"]);
    assert.deepEqual([o.subtotal, o.taxTotal, o.grandTotal].map(Number), [200, 17, 217]);
    assert.deepEqual((await notes(o.id)).map((n) => [n.line_no, n.kind, n.tax_code]), [[1, "fallback", "OLDVAT"], [1, "override", "GST12"]]);
    const logs = await audits(o.id, "order.tax_overridden");
    assert.equal(logs.length, 1);
    assert.deepEqual([logs[0]!.old_values!.tax_code, logs[0]!.new_values!.tax_code, logs[0]!.metadata.reason], ["OLDVAT", "GST12", "Wrong code on product"]);

    const invoice = await invoiceOf(o.id);
    assert.deepEqual([invoice.supplyType, Number(invoice.taxTotal), invoice.items.map((i) => i.taxCode)], ["inter_state", 17, ["GST12", "GST5"]]);
    const now = await b2cs();
    assert.deepEqual([now("29", "12") - before("29", "12"), now("29", "5") - before("29", "5"), now("29", "18") - before("29", "18")], [100, 100, 0]);
    o = await order(o.id);
    assert.equal(o.taxState, "invoiced");
    refused(await override(o, 1, "GST5"), "document_state", "order_invoiced");
    assert.deepEqual((await getInvoice(invoice.id))!.items, invoice.items);

    // Home state, tax-inclusive prices are the order's own even after the profile changes.
    const home = await makeOrder([line("OLD")]);
    ok(await override(home, 1, "GST5"));
    assert.equal(split((await order(home.id)).items[0]!), "CGST:2.5:2.5,SGST:2.5:2.5");
  });

  it("a booked shipment fixes the tax: the courier already knows the amount to collect", async () => {
    as("ops");
    const o = await makeOrder([line("FIVE")], { paymentType: "cod" });
    assert.equal(o.taxState, "editable");
    const [s] = await owner<{ id: string }[]>`
      insert into public.shipments (tenant_id, order_id, awb, carrier, status, route, provider, warehouse_id, payment_mode, cod_amount, currency)
      values (${TENANT_ONE}, ${o.id}, ${`DT${RUN}`}, 'Van', 'created', 'manual', 'manual_transport', ${wh}, 'cod', ${o.grandTotal}, 'INR') returning id`;
    refused(await override(await order(o.id), 1, "GST12"), "document_state", "order_shipped");
    const after = await order(o.id);
    assert.deepEqual([after.taxState, after.grandTotal, after.items[0]!.taxCode], ["shipped", o.grandTotal, "GST5"]);
    await owner`update public.shipments set status = 'cancelled' where id = ${s!.id}`;
    const free = await order(o.id);
    assert.equal(free.taxState, "editable");
    ok(await override(free, 1, "GST12"));
  });

  it("untaxed sales keep their real supply type and stay untaxed after a change", async () => {
    as("ops");
    const o = await makeOrder([line("OLD")], { placeOfSupply: null, billingAddress: { countryCode: "US" }, shippingAddress: { countryCode: "US" } });
    assert.deepEqual([Number(o.taxTotal), o.taxToCheck], [0, false]);
    ok(await override(o, 1, "GST12"));
    const now = await order(o.id);
    assert.deepEqual([Number(now.taxTotal), now.items[0]!.taxCode], [0, "GST12"]);
    assert.equal((await invoiceOf(o.id)).supplyType, "export");
    // No component on the lines says so, yet this reverse-charge sale went to another state.
    const rc = await makeOrder([line("OLD")], { placeOfSupply: "29", reverseCharge: true });
    ok(await override(rc, 1, "GST12"));
    const invoice = await invoiceOf(rc.id);
    assert.deepEqual([Number(invoice.taxTotal), invoice.supplyType], [0, "inter_state"]);
  });

  it("quotation: overrides reload, a rep keeps but cannot change them, conversion copies them, the buyer never sees them", async () => {
    as("ops");
    const rep = (await listAssignees()).find((a) => a.role === "sales_rep")!;
    type QuoteInput = Parameters<typeof quotes.saveQuotationAction>[0];
    const SECRET = `Margin deal ${RUN}`;
    const draft = (lines: ReturnType<typeof line>[], extra: Record<string, unknown> = {}) =>
      ({
        dealId: null, leadId: null, contactId: null, b2bAccountId: null, priceListId: null, warehouseId: wh, assignedUserId: rep.userId, taxProfileId: null,
        placeOfSupply: HOME_POS, buyer: { name: "Buyer Co", phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {}, expiresAt: null,
        internalNotes: null, buyerNotes: null, lines, idempotencyKey: key("q"), ...extra,
      }) as unknown as QuoteInput;
    const kept = line("FIVE", change("GST12", SECRET));
    const input = draft([kept, line("OLD")]);
    const { quotationId: id } = ok(await quotes.saveQuotationAction(input));
    ok(await quotes.saveQuotationAction(input));
    const read = async () => {
      const d = await getQuotation(id);
      assert.ok(d);
      return d;
    };
    let q = await read();
    assert.deepEqual(q.lines.map((l) => [l.taxCode, l.taxNote]), [["GST12", { kind: "override", reason: SECRET }], ["OLDVAT", { kind: "fallback", reason: null }]]);
    assert.equal((await notes(id)).length, 2, "a retry adds no note");

    as("sales");
    q = await read();
    assert.equal(q.lines[0]!.taxNote!.reason, SECRET, "the rep who owns it reloads the override");
    const edit = async (lines: ReturnType<typeof line>[]) =>
      quotes.saveQuotationAction(draft(lines, { quotationId: id, expectedUpdatedAt: (await read()).updatedAt, assignedUserId: null }));
    for (const lines of [[line("FIVE", change("GST5", SECRET))], [line("FIVE", change("GST12", "My reason"))], [kept, line("OLD", change("GST5"))], [kept, kept]]) {
      refused(await edit(lines), "forbidden");
    }
    refused(await quotes.saveQuotationAction(draft([kept], { assignedUserId: null })), "forbidden");
    ok(await quotes.previewQuotationAction({ ...draft([kept, line("OLD")]), quotationId: id } as Parameters<typeof quotes.previewQuotationAction>[0]));
    refused(await quotes.previewQuotationAction(draft([kept]) as Parameters<typeof quotes.previewQuotationAction>[0]), "forbidden");
    const authors = () => owner<{ kind: string; email: string }[]>`
      select d.kind, u.email from public.document_tax_notes d join public.users u on u.id = d.created_by where d.quotation_id = ${id} order by d.line_no`;
    const madeBy = [...(await authors())];
    ok(await edit([{ ...kept, quantity: "2" }, line("OLD")]));
    assert.match(madeBy[0]!.email, /^ops@/);
    assert.deepEqual([...(await authors())], madeBy, "a note kept by the rep still names the manager who made it");

    as("ops");
    q = await read();
    const sent = ok(await quotes.sendQuotationAction({ quotationId: id, expectedUpdatedAt: q.updatedAt, expiresAt: null }));
    const [, , slug, token] = sent.linkPath.split("/");
    const buyer = JSON.stringify(await getPublicQuote(slug!, token!));
    assert.ok(buyer.includes(`DT-${RUN}-FIVE`) && !buyer.includes(SECRET) && !/tax_?note|tax_?code|override|fallback/i.test(buyer), buyer);
    ok(await quotes.transitionQuotationAction({ quotationId: id, expectedUpdatedAt: (await read()).updatedAt, action: "accept", note: "Asha" }));
    // Rates move between the quote and the order; the quoted tax does not.
    await setRates({ GST5: "5", GST12: "14" });
    try {
      const accepted = await read();
      const convert = {
        quotationId: id, expectedUpdatedAt: accepted.updatedAt, target: "sales_order" as const, warehouseId: wh, dueDate: null, overrideCredit: false, notes: null,
        idempotencyKey: key("cv"),
      };
      const { orderId } = ok(await quotes.convertQuotationAction(convert));
      ok(await quotes.convertQuotationAction(convert));
      const o = await order(orderId);
      assert.deepEqual([o.taxTotal, o.grandTotal].map(Number), [accepted.taxTotal, accepted.grandTotal].map(Number));
      assert.deepEqual([...(await notes(orderId))].map(({ line_no, kind, rate, reason }) => [line_no, kind, rate, reason]), [[1, "override", 12, SECRET], [2, "fallback", 18, null]]);
      assert.equal(o.taxToCheck, true);
    } finally {
      await setRates({ GST5: "5", GST12: "12" });
    }
  });

  it("POS: a fallback completes the sale with one note; managers change tax at the till, a rep does not", async () => {
    as("ops");
    type Sale = Parameters<typeof pos.posCheckoutAction>[0];
    const sale = (lines: ReturnType<typeof line>[], amount = "118") =>
      ({
        registerId, lines, payments: [{ method: "upi", amount, reference: null }], customer: { name: null, phone: null, email: null, taxId: null },
        placeOfSupply: null, notes: null, idempotencyKey: key("pos"),
      }) as unknown as Sale;
    const input = sale([line("OLD")]);
    const { orderId } = ok(await pos.posCheckoutAction(input));
    ok(await pos.posCheckoutAction(input));
    assert.deepEqual([...(await notes(orderId))].map((n) => [n.kind, n.tax_code, n.rate]), [["fallback", "OLDVAT", 18]]);
    const o = await order(orderId);
    assert.deepEqual([o.taxToCheck, o.taxState], [true, "invoiced"]);
    refused(await override(o, 1, "GST5"), "document_state");
    const changed = ok(await pos.posCheckoutAction(sale([line("OLD", { taxCode: "GST5" })], "105")));
    assert.deepEqual([...(await notes(changed.orderId))].map((n) => [n.kind, n.tax_code, n.rate, n.reason]), [["override", "GST5", 5, null]]);
    assert.equal((await order(changed.orderId)).taxToCheck, false);
    as("sales");
    refused(await pos.posCheckoutAction(sale([line("OLD", { taxCode: "GST5" })], "105")), "forbidden", "tax_override");
  });
});
