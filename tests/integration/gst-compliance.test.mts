/**
 * Integration: Stage 2 GST. Intra- / inter-state tax on every sales channel, marketplace documents in GSTR-1 and the
 * sales register, e-way bill details and JSON, and the 1 April prefix reminder. Real sessions, the sandbox worker runs
 * in-process; what is changed on Tenant #1 (tax profile, addresses, prefixes, country) is put back.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.80" }) },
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
const b2b = await import("@/app/(dashboard)/b2b/actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const ewayRoute = await import("@/app/(dashboard)/invoices/[invoiceId]/eway-bill/route");
const csvRoute = await import("@/app/(dashboard)/invoices/export/route");
const { getInvoice, getOrder, listDocumentSeries, listOrderEwayBills } = await import("@/lib/orders/queries");
const { listWarehouses } = await import("@/lib/catalog/queries");
const { getShellData, getWorkspaceSettings } = await import("@/lib/tenant/queries");
const { listChannelConnections } = await import("@/lib/marketplace/queries");
const { closeAnonymousPools } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Json = Record<string, unknown>;
type Result<T> = { ok: true; data: T } | { ok: false; error: string; detail?: string | null; fieldErrors?: unknown };
const jars = new Map<string, typeof requestState.jar>();
const as = (user: string) => {
  requestState.jar = jars.get(user)!;
};
const key = (label: string) => `it-gst-${label}-${randomUUID()}`;
function ok<T>(r: Result<T>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.data;
}
const refused = (r: Result<unknown>, error: string) => {
  assert.ok(!r.ok, "expected a refusal");
  assert.equal(r.error, error, JSON.stringify(r));
};
const paise = (v: unknown) => Math.round(Number(v ?? 0) * 100);
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const RANGE = `from=${day(-3)}&to=${day(1)}`;

let profile: { id: string; config: Json };
let warehouse: { id: string; address: Json };
let country: string;
let registerId: string;
let productId: string;
let series: Json[] = [];

const csv = (kind: string, format = "generic") => csvRoute.GET(new Request(`http://local/invoices/export?kind=${kind}&format=${format}&${RANGE}`));
/** Rows of one export without the header. */
async function rows(kind: string, format?: string): Promise<string[][]> {
  const res = await csv(kind, format);
  const text = await res.text();
  assert.equal(res.status, 200, `${kind}: ${text}`);
  const cells = (row: string) => [...row.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => m[1]?.replaceAll('""', '"') ?? m[2] ?? "");
  return text.replace(/^\uFEFF/, "").trim().split("\r\n").slice(1).filter(Boolean).map(cells);
}
/** Tally register lines of one document: [GSTIN, taxable, IGST, CGST, SGST, total]. */
const registerOf = async (number: string) =>
  (await rows("register", "tally")).filter((r) => r[2] === number).map((r) => [r[4], ...[10, 11, 12, 13, 15].map((i) => paise(r[i]))]);

type OrderInput = Parameters<typeof orders.createOrderAction>[0];
const line = (extra: Json = {}) => ({ productId, quantity: "1", unitPrice: "100", description: null, hsnSac: null, taxCode: null, ...extra });
async function sell(extra: Json = {}, lines: Json[] = [line()]): Promise<string> {
  const input = {
    channel: "manual", warehouseId: warehouse.id, b2bAccountId: null, paymentType: "prepaid", currency: "INR", taxProfileId: null, placeOfSupply: HOME_POS,
    customer: { name: `GST ${RUN}`, phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {}, slaDueAt: null, reverseCharge: false,
    notes: null, confirm: true, lines, idempotencyKey: key("ord"), ...extra,
  };
  return ok(await orders.createOrderAction(input as unknown as OrderInput)).orderId;
}
async function bill(orderId: string, documentType: "tax_invoice" | "delivery_challan" = "tax_invoice") {
  const { invoiceId } = ok(await invoices.issueInvoiceAction({ orderId, documentType, dueDate: null, overrideCredit: false, notes: null, idempotencyKey: key("inv") }));
  const invoice = await getInvoice(invoiceId);
  assert.ok(invoice);
  return invoice;
}
const credit = async (invoice: Awaited<ReturnType<typeof bill>>, quantity: string) => {
  ok(
    await invoices.issueCreditNoteAction({
      invoiceId: invoice.id, lines: [{ invoiceItemId: invoice.items[0]!.id, quantity }], reason: "Price agreed later", restockCondition: null, idempotencyKey: key("cn"),
    })
  );
  const [note] = await owner<{ credit_number: string; tax_components: { code: string; amount: number }[] }[]>`
    select c.credit_number, x.tax_components from public.credit_notes c join public.credit_note_items x on x.credit_note_id = c.id where c.invoice_id = ${invoice.id}`;
  return note!;
};
/** Paise by component code over all lines. */
const split = (components: { code: string; amount: string | number }[]) => {
  const out: Record<string, number> = {};
  for (const c of components) out[c.code] = (out[c.code] ?? 0) + paise(c.amount);
  return out;
};
const taxOf = (doc: { items: { taxComponents: { code: string; amount: string }[] | null }[] }) => split(doc.items.flatMap((i) => i.taxComponents ?? []));
const audits = async (action: string) => (await owner<{ n: number }[]>`select count(*)::int as n from public.audit_logs where tenant_id = ${TENANT_ONE} and action = ${action}`)[0]!.n;
const eway = async (id: string) => {
  const res = await ewayRoute.GET(new Request("http://local/eway"), { params: Promise.resolve({ invoiceId: id }) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Json & { issues?: { field: string }[] } };
};
type EwayInput = Parameters<typeof invoices.updateEwayBillDetailsAction>[0];
const transport = (invoiceId: string, extra: Json = {}) =>
  ({
    invoiceId, transportMode: "road", distanceKm: 980, vehicleNumber: "mh 12 ab 1234", vehicleType: "regular", transporterId: null, transporterName: null,
    transporterDocNo: null, transporterDocDate: null, ewayBillNo: null, ewayBillGeneratedAt: null, ...extra,
  }) as unknown as EwayInput;
const setCountry = (code: string) => owner`update public.tenants set country_code = ${code} where id = ${TENANT_ONE}`;

describe("stage 2 GST (real sessions, real DB)", () => {
  before(async () => {
    for (const u of await devUsers.seedDevUsers()) if (u.key !== "newbie") jars.set(u.key, await signInJar(u.email, u.password));
    [profile] = (await owner`select id, config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default order by created_at limit 1`) as unknown as [typeof profile];
    country = (await owner<{ c: string }[]>`select country_code::text as c from public.tenants where id = ${TENANT_ONE}`)[0]!.c;
    await owner`update public.tax_profiles set config = ${owner.json({ ...profile.config, home_region: HOME_POS, prices_include_tax: true, default_rate: "18", rates: { GST5: "5", MILK: "0" }, rate_categories: { MILK: "exempt" } } as never)} where id = ${profile.id}`;
    as("ops");
    const wh = (await listWarehouses())[0]!.id;
    [warehouse] = (await owner`select id, address from public.warehouses where id = ${wh}`) as unknown as [typeof warehouse];
    await owner`update public.warehouses set address = ${owner.json({ line1: "Plot 4, MIDC", city: "Mumbai", region: "MH", postal_code: "400093", country_code: "IN" })} where id = ${wh}`;
    [{ id: productId }] = (await owner`insert into public.products (tenant_id, sku, name, selling_price, hsn_sac)
      values (${TENANT_ONE}, ${`GST-${RUN}`}, 'GST tee', 399.01, '6109') returning id`) as unknown as [{ id: string }];
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId, bucket: "available", movementType: "receipt", quantityDelta: "900", idempotencyKey: key("stk") }));
    registerId = ok(await pos.createPosRegisterAction({ warehouseId: wh, code: `GS-${RUN}`, name: "GST till" })).registerId;
    ok(await pos.openPosSessionAction({ registerId, openingFloat: "100", idempotencyKey: key("open") }));
  });
  after(async () => {
    if (country) await setCountry(country);
    if (profile) await owner`update public.tax_profiles set config = ${owner.json(profile.config as never)} where id = ${profile.id}`;
    if (warehouse) await owner`update public.warehouses set address = ${owner.json(warehouse.address as never)} where id = ${warehouse.id}`;
    for (const s of series) {
      await owner`update public.invoice_number_series set prefix = ${s.prefix as string}, created_at = ${s.created_at as Date},
        fiscal_year_label = ${s.fiscal_year_label as string | null}, fy_confirmed_at = null, fy_confirmed_by = null,
        pending_prefix = null, pending_prefix_from = null where tenant_id = ${TENANT_ONE} and series_key = ${s.series_key as string}`;
    }
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
    await owner.end();
  });

  it("manual, B2B, POS and overridden sales: equal CGST + SGST at home, only IGST elsewhere, also on their credit notes", async () => {
    as("ops");
    const account = async (placeOfSupply: string, taxId: string) =>
      ok(
        await b2b.createB2bAccountAction({
          name: `GST Wholesale ${RUN}-${placeOfSupply}`, taxId, taxIdType: "gstin", billingAddress: {}, shippingAddress: {}, placeOfSupply, countryCode: "IN", creditLimit: "90000", creditTerms: "net_30",
        } as Parameters<typeof b2b.createB2bAccountAction>[0])
      ).accountId;
    // One GSTIN per account and run: a tax ID is unique in the workspace.
    let left = Math.floor(Date.now() / 1000);
    const pan = Array.from({ length: 5 }, () => {
      const letter = String.fromCharCode(65 + (left % 26));
      left = Math.floor(left / 26);
      return letter;
    }).join("");
    for (const [pos2, gstin, home] of [[HOME_POS, `27${pan}0939F1ZV`, true], ["29", `29${pan}0939F1ZV`, false]] as const) {
      const price = [line({ quantity: "3", unitPrice: "399.01" })];
      const accountId = await account(pos2, gstin);
      const manual = await sell({ placeOfSupply: pos2 }, price);
      const wholesale = await sell({ channel: "b2b_wholesale", b2bAccountId: accountId, paymentType: "credit", placeOfSupply: pos2 }, price);
      const changed = await sell({ placeOfSupply: pos2 }, price);
      const before = (await getOrder(changed))!;
      ok(await orders.overrideOrderLineTaxAction({ orderId: changed, lineNo: 1, taxCode: "GST5", reason: "Agreed", expectedUpdatedAt: before.updatedAt, idempotencyKey: key("ovr") }));
      const documents = [];
      for (const id of [manual, wholesale, changed]) documents.push(await bill(id));
      const total = "399.01";
      const till = ok(
        await pos.posCheckoutAction({
          registerId, lines: [{ productId, quantity: "1", description: null, hsnSac: null, taxCode: null }], payments: [{ method: "cash", amount: total, reference: null }],
          customer: { name: null, phone: null, email: null, taxId: null }, placeOfSupply: pos2, notes: null, idempotencyKey: key("pos"),
        } as unknown as Parameters<typeof pos.posCheckoutAction>[0])
      );
      documents.push((await getInvoice(till.invoiceId!))!);
      for (const [i, doc] of documents.entries()) {
        const label = `${pos2} #${i} ${doc.invoiceNumber}`;
        const tax = taxOf(doc);
        assert.equal(doc.supplyType, home ? "intra_state" : "inter_state", label);
        assert.deepEqual(Object.keys(tax).sort(), home ? ["CGST", "SGST"] : ["IGST"], label);
        if (home) assert.equal(tax.CGST, tax.SGST, label);
        const sum = Object.values(tax).reduce((a, b) => a + b, 0);
        assert.equal(sum, paise(doc.taxTotal), label);
        assert.equal(paise(doc.subtotal) + sum, paise(doc.grandTotal), label);
        assert.equal(paise(doc.grandTotal), i === 3 ? 39901 : 119703, `${label}: the buyer pays the marked price`);
        assert.equal(Number(doc.items[0]!.taxRate), i === 2 ? 5 : 18, label);
        const [r] = await registerOf(doc.invoiceNumber);
        assert.deepEqual(r!.slice(1), [paise(doc.subtotal), tax.IGST ?? 0, tax.CGST ?? 0, tax.SGST ?? 0, paise(doc.grandTotal)], label);
        if (i < 3) {
          const note = split((await credit(doc, "1")).tax_components);
          assert.deepEqual(Object.keys(note).sort(), Object.keys(tax).sort(), `${label} credit`);
          if (home) assert.equal(note.CGST, note.SGST, `${label} credit`);
        }
      }
      assert.deepEqual((await rows("gstr1_b2b")).filter((r) => r[2] === documents[1]!.invoiceNumber).map((r) => r[0]), [gstin]);
    }
  });

  it("an exempt code reaches table 8 only", async () => {
    as("ops");
    const nil = async () => (await rows("gstr1_nil")).map((r) => r.slice(1).map(paise));
    const taxable = async () => JSON.stringify([await rows("gstr1_b2b"), await rows("gstr1_b2cl"), await rows("gstr1_b2cs")]);
    const before = [await nil(), await taxable()] as const;
    const invoice = await bill(await sell({ placeOfSupply: "29" }, [line({ taxCode: "MILK", taxReason: "Exempt item", unitPrice: "250" })]));
    assert.equal(paise(invoice.taxTotal), 0);
    const now = await nil();
    assert.equal(now[2]![1]! - before[0][2]![1]!, 25000, "exempt, inter-state, unregistered");
    now[2]![1] = before[0][2]![1]!;
    assert.deepEqual(now, before[0]);
    assert.equal(await taxable(), before[1]);
  });

  it("marketplace invoices and credit notes flow into GSTR-1 and the register once", async () => {
    as("admin");
    const feed =
      (await listChannelConnections()).find((c) => c.connectorId === "flipkart" && c.mode === "sandbox")?.id ??
      ok(await integrations.createChannelConnectionAction({ connectorId: "flipkart", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [warehouse.id] })).connectionId;
    const nilBefore = (await rows("gstr1_nil")).map((r) => r.slice(1).map(paise));
    const started = (await owner<{ t: Date }[]>`select clock_timestamp() as t`)[0]!.t;

    // Page n brings tax situations n and n + 1 of eight.
    for (let page = 0; page < 7; page += 1) {
      ok(await orders.fetchChannelOrdersAction({ connectionId: feed, jobType: "order_fetch", idempotencyKey: key("fetch") }));
      ok(await integrations.runSandboxSyncAction());
    }
    const fresh = await owner<{ id: string }[]>`select id from public.orders where channel_connection_id = ${feed} and created_at >= ${started} and status <> 'cancelled'`;
    assert.ok(fresh.length >= 8, "the sandbox feed ends after 50 pages: reset the local database");
    for (const jobType of ["invoice_fetch", "credit_note_fetch"] as const) {
      for (const { id } of fresh) ok(await orders.queueOrderSyncJobAction({ jobType, orderId: id, idempotencyKey: key(jobType) }));
      for (let i = 0; i < 6; i += 1) {
        ok(await integrations.runSandboxSyncAction());
        const [left] = await owner<{ n: number }[]>`select count(*)::int as n from public.sync_jobs where channel_connection_id = ${feed} and job_type = ${jobType} and status in ('queued', 'running')`;
        if (left!.n === 0) break;
      }
    }
    type Stored = { id: string; order_id: string; number: string; status: string; supply_type: string; gstin: string | null; category: string; taxable: string; tax: string; total: string; components: { code: string; amount: number }[] };
    const invoicesIn = await owner<Stored[]>`
      select i.id, i.order_id, i.invoice_number as number, i.tax_lines_status as status, i.supply_type, i.buyer->>'tax_id' as gstin, x.tax_category as category,
        x.taxable_value as taxable, x.tax_amount as tax, x.line_total as total, x.tax_components as components
      from public.invoices i left join public.invoice_items x on x.invoice_id = i.id where i.source = 'marketplace' and i.created_at >= ${started}`;
    const notesIn = await owner<Stored[]>`
      select c.id, c.order_id, c.credit_number as number, c.tax_lines_status as status, c.supply_type, c.buyer_tax_id as gstin, x.tax_category as category,
        x.taxable_value as taxable, x.tax_amount as tax, x.line_total as total, x.tax_components as components
      from public.credit_notes c left join public.credit_note_items x on x.credit_note_id = c.id where c.source = 'marketplace' and c.created_at >= ${started}`;
    assert.ok(invoicesIn.length >= 8 && notesIn.length >= 8, `${invoicesIn.length} invoices, ${notesIn.length} notes`);
    assert.equal(new Set(invoicesIn.map((d) => `${d.supply_type}|${d.gstin ? 1 : 0}|${d.category}`)).size, 8, "all situations were stored");

    const register = await rows("register", "tally");
    const b2bRows = await rows("gstr1_b2b");
    const cdnr = await rows("gstr1_cdnr");
    for (const [docs, sign] of [[invoicesIn, 1], [notesIn, -1]] as const) {
      for (const d of docs) {
        assert.equal(d.status, "verified", d.number);
        const tax = split(d.components);
        if (d.category === "taxable") {
          assert.deepEqual(Object.keys(tax).sort(), d.supply_type === "intra_state" ? ["CGST", "SGST"] : ["IGST"]);
          assert.equal(tax.CGST, tax.SGST);
          assert.equal(Object.values(tax).reduce((a, b) => a + b, 0), paise(d.tax));
        } else assert.equal(paise(d.tax), 0);
        const mine = register.filter((r) => r[2] === d.number);
        assert.deepEqual(mine.map((r) => [10, 11, 12, 13, 15].map((i) => paise(r[i]))),
          [[paise(d.taxable), tax.IGST ?? 0, tax.CGST ?? 0, tax.SGST ?? 0, paise(d.total)].map((v) => (v === 0 ? 0 : sign * v))], d.number);
        const sheet = sign === 1 ? b2bRows : cdnr;
        assert.equal(sheet.filter((r) => r[2] === d.number).length, d.gstin && d.category === "taxable" ? 1 : 0, `${d.number} in B2B / CDNR`);
      }
    }
    // Table 8: invoices less credit notes, by bucket and kind.
    const expected = nilBefore.map((r) => [...r]);
    for (const [docs, sign] of [[invoicesIn, 1], [notesIn, -1]] as const) {
      for (const d of docs.filter((x) => x.category !== "taxable")) {
        const bucket = (d.gstin ? 0 : 2) + (d.supply_type === "intra_state" ? 1 : 0);
        expected[bucket]![["nil_rated", "exempt", "non_gst"].indexOf(d.category)]! += sign * paise(d.taxable);
      }
    }
    assert.deepEqual((await rows("gstr1_nil")).map((r) => r.slice(1).map(paise)), expected);

    // Channel numbers never enter the ERP From - To ranges.
    const issued = await rows("gstr1_docs");
    assert.ok(issued.length > 0);
    for (const d of [...invoicesIn, ...notesIn]) assert.ok(!issued.flat().includes(d.number));
    for (const r of issued) assert.equal(Number(r[4]) - Number(r[5]), Number(r[6]));

    // An order that also has a live ERP tax invoice counts once; when that is voided, the channel's invoice counts again.
    const one = invoicesIn.find((d) => d.gstin && d.category === "taxable" && notesIn.some((n) => n.order_id === d.order_id))!;
    const note = notesIn.find((n) => n.order_id === one.order_id)!;
    const erpNumber = `DUP-${RUN}`;
    await owner`insert into public.invoices (tenant_id, order_id, invoice_number, invoice_type, status, source, currency, subtotal, tax_total, grand_total, supply_type, tax_regime, place_of_supply, buyer, issued_at)
      select tenant_id, order_id, ${erpNumber}, 'tax_invoice', 'issued', 'erp', currency, subtotal, tax_total, grand_total, supply_type, tax_regime, place_of_supply, buyer, now() from public.invoices where id = ${one.id}`;
    try {
      const once = (await rows("register", "tally")).map((r) => r[2]);
      assert.ok(!once.includes(one.number) && !once.includes(note.number), "the channel's copies step back");
      assert.equal((await rows("gstr1_b2b")).some((r) => r[2] === one.number), false);
      await owner`update public.invoices set status = 'void', voided_at = now() where invoice_number = ${erpNumber}`;
      const again = (await rows("register", "tally")).map((r) => r[2]);
      assert.ok(again.includes(one.number) && again.includes(note.number) && !again.includes(erpNumber));
    } finally {
      await owner`delete from public.invoices where invoice_number = ${erpNumber}`;
    }
  });

  it("e-way bill: the warehouse fills in transport without seeing amounts, a manager downloads the JSON, each step is logged", async () => {
    as("ops");
    const shippingAddress = { line1: "12 Residency Road", city: "Bengaluru", region: "KA", postalCode: "560025", countryCode: "IN" };
    const customer = { name: `Kaveri ${RUN}`, phone: null, email: null, taxId: "29AAGCB7383J1Z4" };
    const orderId = await sell({ placeOfSupply: "29", customer, shippingAddress }, [line({ quantity: "100", unitPrice: "590" })]);
    const invoice = await bill(orderId);
    const edge = await bill(await sell({ placeOfSupply: "29", customer, shippingAddress }, [line({ unitPrice: "50000" })]));
    assert.deepEqual([(await eway(edge.id)).status, (await eway(edge.id)).body.error], [409, "below_threshold"], "exactly 50,000 needs none");

    const missing = await eway(invoice.id);
    assert.deepEqual([missing.status, missing.body.error, missing.headers.get("cache-control")?.includes("no-store")], [422, "incomplete", true]);
    assert.deepEqual(missing.body.issues!.map((i) => i.field), ["transport.mode", "transport.distanceKm"]);

    as("warehouse");
    const [listed] = await listOrderEwayBills(orderId);
    assert.deepEqual([listed!.invoiceId, listed!.need], [invoice.id, "required"]);
    assert.ok(!/59000|50000|590/.test(JSON.stringify(listed).replace(invoice.id, "")), "no amount for the warehouse");
    const updates = await audits("eway_bill.updated");
    const bad = await invoices.updateEwayBillDetailsAction(transport(invoice.id, { distanceKm: 9999, vehicleNumber: "??" }));
    refused(bad, "invalid_input");
    ok(await invoices.updateEwayBillDetailsAction(transport(invoice.id)));
    assert.equal(await audits("eway_bill.updated"), updates + 1);
    assert.equal((await eway(invoice.id)).status, 403, "the file shows prices");
    for (const user of ["sales", "viewer"]) {
      as(user);
      refused(await invoices.updateEwayBillDetailsAction(transport(invoice.id)), "forbidden");
      assert.equal((await eway(invoice.id)).status, 403, user);
    }

    as("ops");
    refused(await invoices.updateEwayBillDetailsAction(transport(randomUUID())), "not_found");
    const exported = await audits("eway_bill.exported");
    const file = await eway(invoice.id);
    assert.equal(file.status, 200, JSON.stringify(file.body));
    assert.match(file.headers.get("content-disposition")!, /^attachment; filename="eway-bill-[\w.-]+\.json"$/);
    assert.match(file.headers.get("cache-control")!, /no-store/);
    const b = (file.body.billLists as Json[])[0]!;
    assert.deepEqual(
      [b.docNo, b.toGstin, b.toStateCode, b.toPincode, b.fromPincode, b.fromStateCode, b.totalValue, b.igstValue, b.cgstValue, b.totInvValue, b.vehicleNo, b.transDistance],
      [invoice.invoiceNumber, "29AAGCB7383J1Z4", 29, 560025, 400093, 27, 50000, 9000, 0, 59000, "MH12AB1234", "980"]
    );
    assert.equal(await audits("eway_bill.exported"), exported + 1, "refusals are not logged as downloads");
    assert.equal((await eway(randomUUID())).status, 404);
    assert.equal((await eway("nope")).status, 400);
  });

  it("1 April: the reminder appears, wrong prefixes are refused, a confirmation clears it and new numbers use the new prefix", async () => {
    as("ops");
    series = [...(await owner<Json[]>`select series_key, prefix, fiscal_year_label, created_at from public.invoice_number_series where tenant_id = ${TENANT_ONE}`)];
    await owner`update public.invoice_number_series set created_at = now() - interval '1 year', fiscal_year_label = null where tenant_id = ${TENANT_ONE}`;
    const reminder = (await getShellData()).fyPrefixReminder;
    assert.ok(reminder?.needed);
    assert.deepEqual((await getWorkspaceSettings()).fyPrefixReminder, reminder);
    assert.ok(reminder.unconfirmedSeries.some((s) => s.seriesKey === "tax_invoice"));
    type Confirm = Parameters<typeof invoices.confirmFiscalYearPrefixesAction>[0];
    const suggested = Object.entries(reminder.suggestedPrefixes).map(([seriesKey, prefix]) => ({ seriesKey, prefix }));
    const input = (list: { seriesKey: string; prefix: string }[], fiscalYear = reminder.targetFy) => ({ fiscalYear, series: list }) as Confirm;

    for (const user of ["sales", "viewer", "warehouse"]) {
      as(user);
      refused(await invoices.confirmFiscalYearPrefixesAction(input(suggested)), "forbidden");
    }
    as("ops");
    const count = await audits("document_series.fy_confirmed");
    for (const bad of [input([]), input(suggested, "FY 2001-02"), input([{ seriesKey: "tax_invoice", prefix: "=1+1" }])]) {
      const r = await invoices.confirmFiscalYearPrefixesAction(bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
    }
    assert.equal(await audits("document_series.fy_confirmed"), count);

    ok(await invoices.confirmFiscalYearPrefixesAction(input(suggested)));
    assert.equal(await audits("document_series.fy_confirmed"), count + 1);
    const after = (await getShellData()).fyPrefixReminder;
    assert.deepEqual([after?.needed, after?.unconfirmedSeries], [false, []]);
    // A dialog that was open meanwhile must not put the old prefixes back.
    const late = await invoices.confirmFiscalYearPrefixesAction(input([{ seriesKey: "tax_invoice", prefix: "OLD-" }]));
    assert.ok(!late.ok && late.fieldErrors?.series_key, JSON.stringify(late));
    assert.equal(await audits("document_series.fy_confirmed"), count + 1);
    if (reminder.effectiveFrom === null || reminder.currentFy === reminder.targetFy) {
      const next = await bill(await sell());
      assert.ok(next.invoiceNumber.startsWith(reminder.suggestedPrefixes.tax_invoice!), next.invoiceNumber);
      assert.ok(next.invoiceNumber.length <= 16);
      const table13 = await rows("gstr1_docs");
      assert.ok(table13.some((r) => r[1] === reminder.suggestedPrefixes.tax_invoice && r[3] === next.invoiceNumber), "the new prefix has its own row");
    }
  });

  it("a prefix that became due on 1 April is shown as the one in use, and a series form opened before it is refused", async () => {
    const stored = async () => (await owner<Json[]>`select prefix, pending_prefix, padding from public.invoice_number_series where tenant_id = ${TENANT_ONE} and series_key = 'tax_invoice'`)[0]!;
    const before = await stored();
    as("admin");
    try {
      await owner`update public.invoice_number_series set prefix = 'OLD-', pending_prefix = 'DUE/', pending_prefix_from = now() - interval '1 minute' where tenant_id = ${TENANT_ONE} and series_key = 'tax_invoice'`;
      const shown = (await listDocumentSeries()).find((s) => s.seriesKey === "tax_invoice");
      assert.deepEqual([shown?.prefix, shown?.pendingPrefix, shown?.pendingFrom], ["DUE/", null, null]);
      refused(await invoices.setDocumentSeriesAction({ seriesKey: "tax_invoice", prefix: "OLD-", padding: 5, expectedPrefix: "OLD-" }), "stale");
      assert.deepEqual([(await stored()).prefix, (await stored()).pending_prefix], ["OLD-", "DUE/"], "nothing was saved");
      ok(await invoices.setDocumentSeriesAction({ seriesKey: "tax_invoice", prefix: "DUE/", padding: 5, expectedPrefix: "DUE/" }));
      assert.deepEqual(await stored(), { prefix: "DUE/", pending_prefix: null, padding: 5 });
    } finally {
      await owner`update public.invoice_number_series set prefix = ${before.prefix as string}, padding = ${before.padding as number}, pending_prefix = null, pending_prefix_from = null where tenant_id = ${TENANT_ONE} and series_key = 'tax_invoice'`;
    }
  });

  it("outside India: GSTR-1, e-way bills and the reminder are closed, the register stays open", async () => {
    as("ops");
    const invoice = await bill(await sell({}, [line({ quantity: "100", unitPrice: "590" })]));
    await setCountry("AE");
    try {
      for (const kind of ["b2b", "b2cl", "b2cs", "cdnr", "cdnur", "nil", "hsn_b2b", "hsn_b2c", "docs"]) assert.equal((await csv(`gstr1_${kind}`)).status, 403, kind);
      const file = await eway(invoice.id);
      assert.deepEqual([file.status, file.body.error], [403, "india_only"]);
      refused(await invoices.updateEwayBillDetailsAction(transport(invoice.id)), "india_only");
      refused(await invoices.confirmFiscalYearPrefixesAction({ fiscalYear: "FY 2026-27", series: [{ seriesKey: "tax_invoice", prefix: "X-" }] }), "india_only");
      assert.deepEqual(await listOrderEwayBills(invoice.orderId!), []);
      assert.equal((await getShellData()).fyPrefixReminder, null);
      assert.equal((await csv("register")).status, 200);
    } finally {
      await setCountry(country);
    }
  });
});
