/**
 * Integration, Ops Step 5A: every list's filters, rules, groups and sorts against the real database, group counts and opened groups,
 * what each role is refused, favourites with their log, and exports that hold the rows of the filtered list. Real Supabase sessions.
 * Adds marked orders, items and invoices to Tenant #1 and removes them again.
 */
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.85" }) },
});
mock.module("next/cache", { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (url: string) => {
      throw new Error(`redirect:${url}`);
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
const TAG = `S5-${RUN}`;

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for setup and for looking at rows; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 2, prepare: false });

const search = await import("@/app/(dashboard)/search/actions");
const ordersCsv = await import("@/app/(dashboard)/orders/export/route");
const catalogCsv = await import("@/app/(dashboard)/catalog/export/route");
const inventoryCsv = await import("@/app/(dashboard)/inventory/export/route");
const invoicesCsv = await import("@/app/(dashboard)/invoices/export/route");
const invoicesZip = await import("@/app/(dashboard)/invoices/export/zip/route");
const { searchGroupsIn, searchRowsIn } = await import("@/lib/search/engine");
const { listSource } = await import("@/lib/search/lists");
const { LIST_KEYS, LISTS } = await import("@/lib/search/registry");
const { OPS_BY_TYPE, searchFromParams } = await import("@/lib/search/state");
const { closeAnonymousPools } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as { seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]> };

type Def = import("@/lib/search/registry").ListDef;
type Input = import("@/lib/search/state").SearchInput;
type Failure = { ok: false; error: string; detail?: string | null; fieldErrors?: Record<string, string[] | undefined> };
const jars = new Map<string, typeof requestState.jar>();
const as = (user: string) => {
  requestState.jar = jars.get(user)!;
};
function ok<T>(r: { ok: true; data: T } | Failure): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.data;
}
const refused = (r: { ok: true } | Failure, error: string, field?: string) => {
  assert.equal(r.ok, false, `expected ${error}`);
  const f = r as Failure;
  assert.equal(f.error, error, JSON.stringify(f));
  if (field) assert.ok(f.fieldErrors?.[field] ?? f.detail === field, JSON.stringify(f));
};
const audits = (entityId: string) =>
  owner<{ action: string; summary: string; metadata: Record<string, unknown>; old_values: Record<string, unknown>; new_values: Record<string, unknown> }[]>`
    select action, summary, metadata, old_values, new_values from public.audit_logs where entity_type = 'saved_search' and entity_id = ${entityId} order by created_at, action`;
const get = (route: { GET: (r: Request) => Promise<Response> }, params: [string, string][]) => route.GET(new Request(`http://local/export?${new URLSearchParams(params)}`));
/** First column of a CSV without its header. */
const column = async (res: Response, name: string) => {
  assert.equal(res.status, 200, await res.clone().text());
  const [header, ...lines] = (await res.text()).replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const at = header!.split(",").indexOf(name);
  assert.ok(at >= 0, header);
  return lines.map((l) => l.split(",")[at]!.replaceAll('"', "")).sort();
};
const allRows = async <K extends "orders" | "catalog_items" | "inventory" | "invoices">(key: K, input: Input) =>
  ok(await search.loadSearchRowsAction(key, "main" as never, { search: input, pageSize: 200 })).rows as Record<string, unknown>[];

const ORDERS: [status: string, channel: string, customer: string | null, total: number, placed: string][] = [
  ["pending", "amazon", "Asha", 100, "2026-01-05T10:00:00Z"], ["pending", "amazon", "asha ", 200, "2026-01-31T20:00:00Z"], ["pending", "manual", "Bela", 300, "2026-02-01T10:00:00Z"],
  ["confirmed", "amazon", "Bela", 400, "2026-02-10T10:00:00Z"], ["confirmed", "manual", null, 500, "2026-02-11T10:00:00Z"], ["cancelled", "shopify", "50%_off", 600, "2026-03-01T10:00:00Z"],
];

describe("ops step 5A: search, groups, favourites and exports (real sessions, real DB)", () => {
  before(async () => {
    for (const u of await devUsers.seedDevUsers()) if (u.key !== "newbie") jars.set(u.key, await signInJar(u.email, u.password));
    const [wh] = await owner<{ id: string }[]>`select id from public.warehouses where tenant_id = ${TENANT_ONE} order by created_at, id limit 1`;
    for (const [i, [status, channel, customer, total, placed]] of ORDERS.entries()) {
      await owner`insert into public.orders (tenant_id, order_number, channel, currency, status, customer_name, subtotal, grand_total, placed_at, warehouse_id, notes)
        values (${TENANT_ONE}, ${`${TAG}-${i + 1}`}, ${channel}, 'INR', ${status}, ${customer}, ${total}, ${total}, ${placed}, ${i % 2 ? wh!.id : null}, ${TAG})`;
    }
    for (const [i, [category, cost, price]] of ([["Shoes, kids", 90, 100], ["shoes, kids", 50, 100], ["Bags", 10, 100], [null, null, 100]] as const).entries()) {
      const [p] = await owner<{ id: string }[]>`insert into public.products (tenant_id, sku, name, category, purchase_cost, cost_price, selling_price)
        values (${TENANT_ONE}, ${`${TAG}-P${i + 1}`}, ${`${TAG} item ${i + 1}`}, ${category}, ${cost}, ${cost}, ${price}) returning id`;
      await owner`insert into public.stock_balances (tenant_id, warehouse_id, product_id, available) values (${TENANT_ONE}, ${wh!.id}, ${p!.id}, ${i * 10})
        on conflict (tenant_id, warehouse_id, product_id) do update set available = excluded.available`;
    }
    for (const [i, [status, buyer, total]] of ([["issued", "Asha", 100], ["issued", "Bela", 250], ["draft", "Bela", 900], ["paid", "Bela", 40]] as const).entries()) {
      await owner`insert into public.invoices (tenant_id, invoice_number, currency, status, invoice_type, buyer, subtotal, grand_total, amount_paid, issued_at)
        values (${TENANT_ONE}, ${`${TAG}-I${i + 1}`}, 'INR', ${status}, 'tax_invoice', ${owner.json({ name: `${TAG} ${buyer}` })}, ${total}, ${total}, ${status === "paid" ? total : 0}, ${status === "draft" ? null : "2026-01-31T20:00:00Z"})`;
    }
  });
  after(async () => {
    await owner`delete from public.saved_searches where tenant_id = ${TENANT_ONE} and name like ${`${TAG}%`}`;
    await owner`delete from public.invoices where tenant_id = ${TENANT_ONE} and invoice_number like ${`${TAG}%`}`;
    await owner`delete from public.orders where tenant_id = ${TENANT_ONE} and order_number like ${`${TAG}%`}`;
    await owner`delete from public.stock_alerts where tenant_id = ${TENANT_ONE} and product_id in (select id from public.products where tenant_id = ${TENANT_ONE} and sku like ${`${TAG}%`})`;
    await owner`delete from public.stock_balances where tenant_id = ${TENANT_ONE} and product_id in (select id from public.products where tenant_id = ${TENANT_ONE} and sku like ${`${TAG}%`})`;
    await owner`delete from public.products where tenant_id = ${TENANT_ONE} and sku like ${`${TAG}%`}`;
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
    await owner.end();
  });

  for (const listKey of LIST_KEYS) {
    for (const [view, definition] of Object.entries(LISTS[listKey].views)) {
      it(`${listKey}/${view}: every filter, rule, group and sort runs, and groups add up to the list`, async () => {
        as("admin");
        const def = definition as Def;
        const source = listSource(listKey, view);
        await source.read(async (tx, role) => {
          const rows = (input: Input, extra = {}) => searchRowsIn(tx, source, { search: input, pageSize: 5, ...extra }, role);
          const total = (await rows({})).total;
          const uuid = "00000000-0000-4000-8000-000000000001";
          const sample = { code: ["INR", "manual_transport", "none", `manual:${uuid}`], uuid: [uuid, TENANT_ONE], text: ["Shoes, kids", "x"], flag: ["true"], date: ["2020-01-01..2030-01-31"] };
          for (const [name, f] of Object.entries(def.filters)) {
            if (f.inactive) continue;
            const values = f.kind === "enum" ? [...f.values] : f.kind === "code" ? sample.code.filter((v) => f.pattern.test(v)) : sample[f.kind];
            const each = [];
            for (const v of values) each.push((await rows({ filters: { [name]: [v] } })).total);
            const together = (await rows({ filters: { [name]: values } })).total;
            assert.ok(together <= total && together >= Math.max(...each) && together <= each.reduce((a, b) => a + b, 0), `${name}: ${each} together ${together} of ${total}`);
          }
          for (const [field, { type }] of Object.entries(def.fields)) {
            for (const op of OPS_BY_TYPE[type]) {
              const v = { text: "a", number: "10.5", date: "2026-02-01" }[type];
              const end = { text: "b", number: "20", date: "2026-02-28" }[type];
              const found = await rows({ rules: [op === "is_empty" ? { field, op } : { field, op, value: op === "between" ? [v, end] : v }] });
              assert.ok(found.total <= total, `${field} ${op}`);
            }
          }
          for (const by of Object.keys(def.sorts)) {
            for (const dir of ["asc", "desc"] as const) {
              const pages = [await rows({ sort: { by, dir } }, { pageSize: 3 }), await rows({ sort: { by, dir } }, { pageSize: 3, page: 2 })];
              const seen = pages.flatMap((p) => p.rows.map((r) => JSON.stringify(r)));
              assert.equal(new Set(seen).size, Math.min(total, 6), `${by} ${dir}: pages overlap`);
            }
          }
          const groupings = Object.entries(def.groups).flatMap(([name, g]) => (g.kind === "date" ? ["day", "week", "month"].map((b) => `${name}:${b}`) : [name]));
          for (const [i, entry] of groupings.entries()) {
            const groupBy = groupings.length > 1 ? [entry, groupings[(i + 1) % groupings.length]!] : [entry];
            const all = [];
            for (let page = 1; ; page += 1) {
              const got = await searchGroupsIn(tx, source, { search: { groupBy }, page, pageSize: 200 }, role);
              assert.equal(got.total, total, `${entry}: total`);
              all.push(...got.groups);
              if (page * 200 >= got.groupCount) break;
            }
            assert.equal(all.reduce((n, g) => n + g.count, 0), total, `${entry}: groups add up`);
            assert.equal(new Set(all.map((g) => g.key)).size, all.length, `${entry}: keys are unique`);
            for (const g of all) if (g.subGroups && g.subGroupCount! <= 100) assert.equal(g.subGroups.reduce((n, s) => n + s.count, 0), g.count, `${groupBy}: ${g.key}`);
            for (const g of [...all.slice(0, 2), ...all.filter((x) => x.key === null).slice(0, 1)]) {
              assert.equal((await rows({ groupBy }, { path: [g.key] })).total, g.count, `${entry}: opening ${g.key}`);
              const sub = g.subGroups?.at(-1);
              if (sub) assert.equal((await rows({ groupBy }, { path: [g.key, sub.key] })).total, sub.count, `${groupBy}: opening ${g.key} / ${sub.key}`);
            }
          }
        });
      });
    }
  }

  it("orders: OR within a filter, AND across, rules, and day boundaries of the workspace", async () => {
    as("viewer");
    const numbers = async (input: Input) => (await allRows("orders", { q: TAG, ...input })).map((r) => Number(String(r.orderNumber).split("-").pop())).sort();
    assert.deepEqual(await numbers({ filters: { status: ["pending", "confirmed"], channel: ["amazon"] } }), [1, 2, 4]);
    assert.deepEqual(await numbers({ filters: { status: ["pending", "confirmed"], channel: ["amazon"] }, rules: [{ field: "total", op: "gte", value: "200" }, { field: "customerName", op: "contains", value: "ASH" }] }), [2]);
    assert.deepEqual(await numbers({ filters: { notCancelled: ["true"] } }), [1, 2, 3, 4, 5]);
    assert.deepEqual(await numbers({ rules: [{ field: "customerName", op: "contains", value: "%_" }] }), [6], "% and _ are plain characters");
    assert.deepEqual(await numbers({ rules: [{ field: "customerName", op: "is_empty" }] }), [5]);
    const [t] = await owner<{ timezone: string | null }[]>`select timezone from public.tenants where id = ${TENANT_ONE}`;
    const january = t!.timezone === "Asia/Kolkata" ? [1] : [1, 2];
    assert.deepEqual(await numbers({ filters: { orderDate: ["2026-01-01..2026-01-31"] } }), january, "20:00 UTC on 31 January is February in India");
    const months = ok(await search.loadSearchGroupsAction("orders", "main", { search: { q: TAG, groupBy: ["orderDate:month"] } }));
    assert.equal(months.groups.find((g) => g.key === "2026-01-01")!.count, january.length, "groups use the same days");
  });

  it("orders: group headers carry exact counts and amounts, and open to exactly their rows", async () => {
    as("ops");
    const input = { q: TAG, groupBy: ["status", "customer"] };
    const got = ok(await search.loadSearchGroupsAction("orders", "main", { search: input }));
    assert.deepEqual([got.total, got.groupCount], [6, 3]);
    assert.deepEqual(got.groups.map((g) => [g.key, g.count, Number(g.totalAmount), g.currency]), [["pending", 3, 600, "INR"], ["confirmed", 2, 900, "INR"], ["cancelled", 1, 600, "INR"]]);
    assert.deepEqual(got.groups[0]!.subGroups!.map((g) => [g.key, g.label?.toLowerCase(), g.count, Number(g.totalAmount)]), [["asha", "asha", 2, 300], ["bela", "bela", 1, 300]], "spaces and capitals make no group");
    assert.deepEqual(got.groups[1]!.subGroups!.map((g) => [g.key, g.count]), [["bela", 1], [null, 1]]);
    const second = ok(await search.loadSearchGroupsAction("orders", "main", { search: input, path: ["pending"] }));
    assert.deepEqual([second.total, second.groups.map((g) => g.count)], [3, [2, 1]]);
    const open = ok(await search.loadSearchRowsAction("orders", "main", { search: { ...input, sort: { by: "total", dir: "desc" } }, path: ["pending", "asha"], pageSize: 1 }));
    assert.deepEqual([open.total, open.rows.map((r) => Number(r.grandTotal))], [2, [200]]);
    // Two currencies: no made-up sum.
    await owner`update public.orders set currency = 'USD' where tenant_id = ${TENANT_ONE} and order_number = ${`${TAG}-1`}`;
    const mixed = ok(await search.loadSearchGroupsAction("orders", "main", { search: input }));
    assert.ok(mixed.groups.every((g) => !("totalAmount" in g) && !("currency" in g)));
    await owner`update public.orders set currency = 'INR' where tenant_id = ${TENANT_ONE} and order_number = ${`${TAG}-1`}`;
  });

  it("warehouse staff: no amounts in filters, sorts, rows or headers", async () => {
    as("warehouse");
    refused(await search.loadSearchRowsAction("orders", "main", { search: { rules: [{ field: "total", op: "gt", value: "1" }] } }), "forbidden", "search_field");
    refused(await search.loadSearchRowsAction("orders", "main", { search: { sort: { by: "total", dir: "asc" } } }), "forbidden", "search_field");
    refused(await search.loadSearchRowsAction("shipments", "main", { search: { rules: [{ field: "codAmount", op: "gt", value: "1" }] } }), "forbidden", "search_field");
    const got = ok(await search.loadSearchGroupsAction("orders", "main", { search: { q: TAG, groupBy: ["status", "customer"] } }));
    assert.equal(got.total, 6);
    assert.ok(!/totalAmount|currency|base/.test(JSON.stringify(got)), JSON.stringify(got.groups[0]));
    for (const [key, view] of [["invoices", "main"], ["quotations", "main"], ["crm", "deals"], ["purchase_orders", "main"], ["reconciliation", "freight"]] as const) {
      refused(await search.loadSearchGroupsAction(key, view as never, { search: { groupBy: ["status"] } }), "forbidden");
      refused(await search.loadSearchRowsAction(key, view as never, { search: {} }), "forbidden");
    }
  });

  it("cost and margin: managers filter by them, everyone else is refused", async () => {
    const low: Input = { q: TAG, rules: [{ field: "marginPct", op: "lt", value: "30" }] };
    as("ops");
    assert.deepEqual((await allRows("catalog_items", low)).map((r) => r.sku), [`${TAG}-P1`]);
    for (const user of ["sales", "viewer", "warehouse"]) {
      as(user);
      refused(await search.loadSearchRowsAction("catalog_items", "main", { search: low }), "forbidden", "search_field");
      refused(await search.loadSearchGroupsAction("catalog_products", "main", { search: { rules: [{ field: "purchaseCost", op: "gt", value: "0" }], groupBy: ["brand"] } }), "forbidden", "search_field");
      refused(await search.saveSavedSearchAction({ listKey: "catalog_items", name: `${TAG} cost`, search: low }), "forbidden", "search_field");
      assert.equal((await get(catalogCsv, [["rule", "costPrice:gt:1"]])).status, 403);
    }
    as("viewer");
    const byCategory = ok(await search.loadSearchGroupsAction("catalog_items", "main", { search: { q: TAG, groupBy: ["category"] } }));
    assert.deepEqual(byCategory.groups.map((g) => [g.key, g.count]), [["shoes, kids", 2], ["bags", 1], [null, 1]]);
    assert.equal((await allRows("catalog_items", { q: TAG, filters: { category: ["SHOES, KIDS", "Bags"] } })).length, 3);
  });

  it("bad requests are refused with the reason", async () => {
    as("admin");
    const rows = (request: object, key = "orders", view = "main") => search.loadSearchRowsAction(key as "orders", view as "main", request as never);
    refused(await rows({ search: { rules: Array(11).fill({ field: "orderNumber", op: "eq", value: "1" }) } }), "invalid_input", "rules");
    refused(await rows({ search: { rules: [{ field: "id) or (1=1", op: "eq", value: "1" }] } }), "invalid_input", "rules.0");
    refused(await rows({ search: {}, tenantId: "x" }), "invalid_input");
    refused(await rows({ search: {}, pageSize: 5000 }), "invalid_input", "pageSize");
    refused(await rows({ search: { groupBy: ["status"] }, path: ["a", "b"] }), "invalid_input", "path");
    refused(await rows({ search: {} }, "users"), "invalid_input", "listKey");
    refused(await rows({ search: {} }, "crm", "main"), "invalid_input", "view");
    assert.equal(ok(await rows({ search: { groupBy: ["status"] }, path: ["' or 1=1 --"] })).total, 0);
    requestState.jar = new (requestState.jar.constructor as new () => typeof requestState.jar)();
    refused(await rows({ search: {} }), "session_invalid");
  });

  it("favourites: saved, shared, changed, started with and deleted, one log row each", async () => {
    const mine: Input = { filters: { status: ["pending", "confirmed"] }, rules: [{ field: "total", op: "gt", value: "100" }], groupBy: ["channel"] };
    const list = async (user: string) => {
      as(user);
      return ok(await search.listSavedSearchesAction("orders")).filter((s) => s.name.startsWith(TAG));
    };
    as("sales");
    const { id } = ok(await search.saveSavedSearchAction({ listKey: "orders", name: `  ${TAG} mine `, search: mine, isDefault: true }));
    refused(await search.saveSavedSearchAction({ listKey: "orders", name: `${TAG} MINE`, search: {} }), "duplicate", "name");
    refused(await search.saveSavedSearchAction({ listKey: "orders", name: `${TAG} shared`, search: {}, isShared: true }), "forbidden");
    refused(await search.saveSavedSearchAction({ listKey: "ledger", name: `${TAG} l`, search: {} }), "forbidden");
    refused(await search.saveSavedSearchAction({ listKey: "crm", name: `${TAG} l`, search: {} }), "invalid_input", "view");
    const [saved] = await list("sales");
    assert.deepEqual([saved!.name, saved!.isOwner, saved!.isDefault, saved!.isShared, saved!.canDelete, saved!.blocked], [`${TAG} mine`, true, true, false, true, null]);
    assert.deepEqual([saved!.search!.filters, saved!.search!.rules, saved!.search!.groupBy], [mine.filters, mine.rules, mine.groupBy]);
    refused(await search.updateSavedSearchAction({ id, expectedUpdatedAt: saved!.updatedAt, isShared: true }), "forbidden");
    for (const other of ["admin", "ops", "viewer"]) {
      assert.deepEqual(await list(other), [], `${other} does not see a private one`);
      refused(await search.deleteSavedSearchAction({ id, expectedUpdatedAt: saved!.updatedAt }), "not_found");
      refused(await search.updateSavedSearchAction({ id, expectedUpdatedAt: saved!.updatedAt, name: "x" }), "not_found");
    }
    const created = await audits(id);
    assert.equal(created.length, 1);
    assert.ok(!JSON.stringify(created).includes(`${TAG} mine`), "the log does not name a private favourite");

    as("ops");
    const shared = ok(await search.saveSavedSearchAction({ listKey: "orders", name: `${TAG} team`, search: mine, isShared: true })).id;
    const [forWarehouse] = await list("warehouse");
    assert.deepEqual([forWarehouse!.id, forWarehouse!.search, forWarehouse!.blocked, forWarehouse!.canDelete, forWarehouse!.canEdit], [shared, null, "forbidden", false, false], "uses an amount");
    assert.ok(!JSON.stringify(forWarehouse).includes("total"));
    const seen = (await list("sales")).find((s) => s.id === shared)!;
    assert.deepEqual([seen.isOwner, seen.isDefault, seen.canDelete, seen.search!.rules], [false, false, false, mine.rules]);
    refused(await search.updateSavedSearchAction({ id: shared, expectedUpdatedAt: seen.updatedAt, name: "x" }), "forbidden");
    refused(await search.setDefaultSavedSearchAction({ id: shared, expectedUpdatedAt: seen.updatedAt, isDefault: true }), "forbidden");
    refused(await search.deleteSavedSearchAction({ id: shared, expectedUpdatedAt: seen.updatedAt }), "forbidden");

    as("ops");
    assert.ok((await search.updateSavedSearchAction({ id: shared, expectedUpdatedAt: seen.updatedAt, name: `${TAG} crew`, search: { filters: { status: ["packed"] } } })).ok);
    refused(await search.updateSavedSearchAction({ id: shared, expectedUpdatedAt: seen.updatedAt, name: "late" }), "stale");
    const [now] = await list("warehouse");
    assert.deepEqual([now!.name, now!.blocked, now!.search!.filters], [`${TAG} crew`, null, { status: ["packed"] }]);
    as("admin");
    assert.ok((await search.deleteSavedSearchAction({ id: shared, expectedUpdatedAt: now!.updatedAt })).ok, "an admin deletes a colleague's shared one");
    assert.deepEqual((await audits(shared)).map((a) => a.action), ["saved_search.created", "saved_search.updated", "saved_search.deleted"]);

    as("sales");
    const next = ok(await search.saveSavedSearchAction({ listKey: "orders", name: `${TAG} next`, search: {} })).id;
    const both = await list("sales");
    const clicks = await Promise.all([id, next].map((x) => search.setDefaultSavedSearchAction({ id: x, expectedUpdatedAt: both.find((s) => s.id === x)!.updatedAt, isDefault: true })));
    assert.ok(clicks.some((r) => r.ok), JSON.stringify(clicks));
    assert.equal((await list("sales")).filter((s) => s.isDefault).length, 1, "never two");
    for (const s of await list("sales")) assert.ok((await search.deleteSavedSearchAction({ id: s.id, expectedUpdatedAt: s.updatedAt })).ok);
    assert.deepEqual(await list("sales"), []);
  });

  it("favourites: the 51st is refused with its own code", async () => {
    as("viewer");
    const [me] = await owner<{ id: string }[]>`select id from public.users where email = 'viewer@founder.test'`;
    await owner`insert into public.saved_searches (tenant_id, owner_user_id, list_key, name, search_json) select ${TENANT_ONE}, ${me!.id}, 'suppliers', ${TAG} || n, '{}' from generate_series(1, 50) n`;
    await owner`insert into public.saved_searches (tenant_id, owner_user_id, list_key, name, search_json) select ${TENANT_ONE}, ${me!.id}, 'shipments', ${TAG} || n, '{}' from generate_series(1, 49) n`;
    const two = await Promise.all([1, 2].map((n) => search.saveSavedSearchAction({ listKey: "shipments", name: `${TAG} race ${n}`, search: {} })));
    assert.equal(two.filter((r) => r.ok).length, 1, "one place left for two");
    refused(two.find((r) => !r.ok)!, "saved_search_limit");
  });

  it("a favourite with something the list no longer has is listed, not opened", async () => {
    const [me] = await owner<{ id: string }[]>`select id from public.users where email = 'viewer@founder.test'`;
    await owner`insert into public.saved_searches (tenant_id, owner_user_id, list_key, name, search_json) values (${TENANT_ONE}, ${me!.id}, 'inventory', ${`${TAG} old`}, '{"filters": {"gone": ["1"]}}')`;
    as("viewer");
    const [old] = ok(await search.listSavedSearchesAction("inventory")).filter((s) => s.name === `${TAG} old`);
    assert.deepEqual([old!.search, old!.blocked, old!.canDelete], [null, "outdated", true]);
  });

  it("CSV files hold the rows of the filtered list", async () => {
    as("admin");
    const p = (...list: [string, string][]): [string, string][] => [["q", TAG], ...list];
    const input = (key: "orders" | "catalog_items" | "inventory" | "invoices", params: [string, string][]) => {
      const raw: Record<string, string[]> = {};
      for (const [k, v] of params) (raw[k] ??= []).push(v);
      return searchFromParams(key, "main", raw);
    };
    for (const params of [p(["status", "pending,confirmed"], ["channel", "amazon"]), p(["rule", "total:between:200..500"], ["rule", "customerName:neq:bela"]), p(["orderDate", "2026-02-01..2026-02-28"])]) {
      const listed = (await allRows("orders", input("orders", params))).map((r) => String(r.orderNumber)).sort();
      assert.ok(listed.length > 0 && listed.length < 6, String(listed));
      assert.deepEqual(await column(await get(ordersCsv, params), "order_number"), listed);
    }
    for (const params of [p(["category", "Shoes, kids"], ["category", "Bags"]), p(["rule", "marginPct:gte:50"])]) {
      const listed = (await allRows("catalog_items", input("catalog_items", params))).map((r) => String(r.sku)).sort();
      assert.ok(listed.length > 0 && listed.length < 4, String(listed));
      assert.deepEqual(await column(await get(catalogCsv, params), "sku"), listed);
      const stock = [...params.filter(([k]) => k !== "rule"), ["rule", "available:gte:10"] as [string, string]];
      assert.deepEqual(await column(await get(inventoryCsv, stock), "sku"), (await allRows("inventory", input("inventory", stock))).map((r) => String(r.sku)).sort());
    }
    assert.equal((await get(ordersCsv, [["status", "nope"]])).status, 400);
    assert.equal((await get(catalogCsv, [["rule", "nope:eq:1"]])).status, 400);
    const [log] = await owner<{ metadata: { filters: Record<string, unknown> } }[]>`select metadata from public.audit_logs where action = 'export.csv' and metadata->>'export' = 'orders' order by created_at desc limit 1`;
    assert.equal(log!.metadata.filters.orderDate, "2026-02-01..2026-02-28");
  });

  it("invoice exports: a filtered register and ZIP hold the listed invoices, and a return stays whole", async () => {
    as("admin");
    const dates: [string, string][] = [["from", "2026-01-31"], ["to", "2026-02-01"]];
    const register: [string, string][] = [["kind", "register"], ["format", "generic"], ...dates, ["q", TAG], ["status", "issued,paid"], ["rule", "total:lt:200"], ["issuedDate", "2020-01-01..2020-01-02"]];
    const res = await get(invoicesCsv, register);
    assert.equal(res.status, 200, await res.clone().text());
    const [log] = await owner<{ metadata: Record<string, unknown> }[]>`select metadata from public.audit_logs where action = 'export.csv' and entity_type = 'invoice' order by created_at desc limit 1`;
    const listed = await allRows("invoices", { q: TAG, filters: { status: ["issued", "paid"], issuedDate: ["2026-01-31..2026-02-01"] }, rules: [{ field: "total", op: "lt", value: "200" }] });
    assert.deepEqual(listed.map((r) => r.invoiceNumber).sort(), [`${TAG}-I1`, `${TAG}-I4`]);
    assert.equal(log!.metadata.documents, 2);
    assert.ok(log!.metadata.filters);
    assert.equal((await get(invoicesCsv, [["kind", "gstr1_docs"], ["format", "generic"], ...dates, ["status", "paid"]])).status, 400);
    assert.equal((await get(invoicesCsv, [["kind", "gstr1_docs"], ["format", "generic"], ...dates])).status, 200);
    assert.equal((await get(invoicesCsv, [["kind", "register"], ...dates, ["rule", "x:eq:1"]])).status, 400);
    const zip = await get(invoicesZip, [...dates, ["q", TAG], ["source", "erp,marketplace"], ["rule", "total:lt:200"]]);
    assert.equal(zip.status, 200);
    const names = Buffer.from(await zip.arrayBuffer()).toString("latin1");
    assert.deepEqual([1, 2, 3, 4].map((n) => names.includes(`${TAG}-I${n}`)), [true, false, false, true]);
    as("sales");
    assert.equal((await get(invoicesCsv, register)).status, 403);
  });
});
