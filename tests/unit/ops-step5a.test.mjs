/** Ops Step 5A: the search shared by every list. URL <-> search <-> SQL, what is refused, and favourites input. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { flagIs, oneOf, searchOrder, searchWhere, textKey } from "../../lib/search/compile.ts";
import { searchFailure, searchFailureResponse } from "../../lib/search/errors.ts";
import { LIST_KEYS, listDef, LISTS } from "../../lib/search/registry.ts";
import { savedSearchCreateSchema, savedSearchUpdateSchema } from "../../lib/search/saved-search-schemas.ts";
import {
  checkSearch, OPS_BY_TYPE, rawParams, removeChip, replaceSearch, searchChips, SearchForbiddenError, searchFromParams, SearchInputError, searchToParams, toSearchInput,
} from "../../lib/search/state.ts";

const read = (listKey, query, role = "tenant_admin", view = "main") => checkSearch(listKey, view, searchFromParams(listKey, view, rawParams(new URLSearchParams(query))), role);
const problem = (fn) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof SearchForbiddenError) return `forbidden@${err.path}`;
    if (err instanceof SearchInputError) return `${err.problem}@${err.path}`;
    throw err;
  }
  return "accepted";
};
const rules = (...list) => ({ rules: list });
const id = (n) => `00000000-0000-4000-8000-00000000000${n}`;

describe("search in the URL", () => {
  it("reads several values as a list, in either notation, each once", () => {
    assert.deepEqual(read("orders", "status=pending,confirmed").filters, { status: ["pending", "confirmed"] });
    assert.deepEqual(read("orders", "status=pending&status=confirmed&status=pending").filters, { status: ["pending", "confirmed"] });
    assert.deepEqual(read("catalog_items", "category=Shoes%2C%20kids&category=Bags").filters, { category: ["Shoes, kids", "Bags"] }, "a comma inside a category is not a separator");
  });

  it("reads the single-value links of before exactly as they were", () => {
    assert.deepEqual(read("orders", "status=pending&sla=overdue&tax=check&channel=amazon&page=3&orderId=x").filters, { status: ["pending"], sla: ["overdue"], tax: ["check"], channel: ["amazon"] });
    assert.deepEqual(read("catalog_items", "lowStockOnly=true&listing=nowhere&tax=code:GST5&kind=bundle").filters, { kind: ["bundle"], lowStockOnly: ["true"], listing: ["nowhere"], tax: ["code:GST5"] });
    assert.deepEqual(read("catalog_items", "lowStockOnly=false&stockAttention=1").filters, { stockAttention: ["true"] });
    assert.deepEqual(read("inventory", `warehouseId=${id(1).toUpperCase()}`).filters, { warehouseId: [id(1)] });
    assert.deepEqual(read("orders", "status=&q=").filters, {}, "empty = absent");
    assert.deepEqual(read("orders", "status=all").filters, {});
    assert.deepEqual(read("invoices", "from=2026-04-01&to=2026-04-30").filters, { issuedDate: ["2026-04-01..2026-04-30"] });
    assert.deepEqual(read("invoices", "from=2026-04-01").filters, { issuedDate: ["2026-04-01.."] });
  });

  it("refuses an unknown value, or drops it only where a page always did", () => {
    assert.equal(problem(() => read("orders", "status=pending,nope")), "invalid_value@filters.status");
    assert.deepEqual(searchFromParams("invoices", "main", { status: "nope,paid", from: "bad", to: "2026-04-30" }, { lenient: true }).filters, { status: ["paid"], issuedDate: ["..2026-04-30"] });
  });

  it("writes and reads back the same search", () => {
    const state = checkSearch("orders", "main", {
      q: "a&b", filters: { status: ["pending", "confirmed"], orderDate: ["2026-01-01..2026-01-31"], notCancelled: ["true"] },
      rules: [
        { field: "customerName", op: "contains", value: "A: b, c..d" }, { field: "total", op: "between", value: ["10", "20.5"] },
        { field: "dispatchBy", op: "is_empty" }, { field: "orderDate", op: "gte", value: "2026-01-01" },
      ],
      groupBy: ["status", "orderDate:month"], sort: { by: "total", dir: "desc" },
    }, "tenant_admin");
    const url = searchToParams("orders", state).toString();
    assert.deepEqual(read("orders", url), state);
    assert.deepEqual(checkSearch("orders", "main", JSON.parse(JSON.stringify(toSearchInput(state))), "tenant_admin"), state, "stored and read back");
    const kept = replaceSearch(new URLSearchParams("orderId=1&page=4&status=packed&rule=total:gt:5&sort=total"), "orders", { ...state, rules: [], filters: {}, groupBy: [], sort: null, q: null });
    assert.equal(kept.toString(), "orderId=1", "other parameters stay, the page number goes");
  });

  it("shows chips, and removes one of them", () => {
    const state = read("orders", "q=ann&status=pending,packed&rule=total:gt:100&groupBy=channel,orderDate:week");
    const chips = searchChips(state);
    assert.deepEqual(chips.map((c) => [c.kind, c.field, c.values, c.op, c.bucket]), [
      ["q", undefined, ["ann"], undefined, undefined], ["filter", "status", ["pending", "packed"], undefined, undefined], ["rule", "total", ["100"], "gt", undefined],
      ["group", "channel", undefined, undefined, null], ["group", "orderDate", undefined, undefined, "week"],
    ]);
    assert.equal(new Set(chips.map((c) => c.id)).size, chips.length);
    const left = chips.reduce((s, c) => (c.kind === "filter" ? s : removeChip(s, c.id)), state);
    assert.equal(searchToParams("orders", left).toString(), "status=pending%2Cpacked");
  });
});

describe("what is refused", () => {
  it("more than 10 rules", () => {
    const many = (n) => rules(...Array.from({ length: n }, () => ({ field: "sku", op: "contains", value: "a" })));
    assert.equal(problem(() => checkSearch("catalog_items", "main", many(10), "viewer")), "accepted");
    assert.equal(problem(() => checkSearch("catalog_items", "main", many(11), "viewer")), "too_many_rules@rules");
    assert.equal(problem(() => read("catalog_items", Array(11).fill("rule=sku:contains:a").join("&"))), "too_many_rules@rules");
  });

  it("fields, operators, groups and sorts the list does not have, names of Object included", () => {
    for (const [input, want] of [
      [rules({ field: "grand_total", op: "gt", value: "1" }), "unknown_field@rules.0"],
      [rules({ field: "constructor", op: "eq", value: "1" }), "unknown_field@rules.0"],
      [rules({ field: "customerName", op: "gt", value: "1" }), "unknown_operator@rules.0"],
      [rules({ field: "customerName", op: "; drop table", value: "1" }), "unknown_operator@rules.0.op"],
      [rules({ field: "total", op: "gt", value: "1 or 1=1" }), "invalid_value@rules.0"],
      [rules({ field: "total", op: "gt", value: "1e9" }), "invalid_value@rules.0"],
      [rules({ field: "total", op: "between", value: "1" }), "invalid_value@rules.0"],
      [rules({ field: "total", op: "gt", value: ["1", "2"] }), "invalid_value@rules.0"],
      [rules({ field: "total", op: "is_empty", value: "x" }), "invalid_value@rules.0"],
      [rules({ field: "orderDate", op: "eq", value: "2026-02-30" }), "invalid_value@rules.0"],
      [rules({ field: "customerName", op: "contains", value: "  " }), "invalid_value@rules.0"],
      [{ filters: { toString: ["1"] } }, "unknown_field@filters.toString"],
      [{ filters: { labelStatus: ["printed"] } }, "unknown_field@filters.labelStatus"],
      [{ filters: { orderDate: ["2026-01-01..2026-01-02", "2026-02-01..2026-02-02"] } }, "invalid_value@filters.orderDate"],
      [{ filters: { store: ["x' or 1=1"] } }, "invalid_value@filters.store"],
      [{ groupBy: ["status", "status"] }, "duplicate_group@groupBy.1"],
      [{ groupBy: ["orderDate"] }, "unknown_group@groupBy.0"],
      [{ groupBy: ["orderDate:year"] }, "unknown_group@groupBy.0"],
      [{ groupBy: ["status:day"] }, "unknown_group@groupBy.0"],
      [{ groupBy: ["status", "channel", "store"] }, "shape@groupBy"],
      [{ sort: { by: "id", dir: "asc" } }, "unknown_sort@sort"],
      [{ where: "1=1" }, "shape@search"],
      [{ view: "deals" }, "unknown_view@view"],
      [null, "shape@search"],
    ]) assert.equal(problem(() => checkSearch("orders", "main", input, "tenant_admin")), want, JSON.stringify(input));
    assert.equal(problem(() => checkSearch("crm", "toString", {}, "tenant_admin")), "unknown_view@view");
  });

  it("cost and margin for everyone but managers, wherever the name is used", () => {
    for (const role of ["sales_rep", "viewer", "warehouse_staff"]) {
      for (const key of ["catalog_items", "catalog_products"]) {
        for (const field of ["costPrice", "purchaseCost", "extraCost", "marginPct"]) {
          assert.equal(problem(() => checkSearch(key, "main", rules({ field, op: "gt", value: "0" }), role)), "forbidden@rules.0");
          assert.equal(problem(() => checkSearch(key, "main", rules({ field, op: "nonsense", value: "0" }), role)), "unknown_operator@rules.0.op");
          assert.equal(problem(() => checkSearch(key, "main", { filters: { [field]: ["1"] } }, role)), `forbidden@filters.${field}`);
          assert.equal(problem(() => checkSearch(key, "main", { groupBy: [field] }, role)), "forbidden@groupBy.0");
          assert.equal(problem(() => checkSearch(key, "main", { sort: { by: field, dir: "asc" } }, role)), "forbidden@sort");
        }
      }
    }
    for (const role of ["tenant_admin", "operations_manager"]) assert.equal(problem(() => checkSearch("catalog_items", "main", rules({ field: "marginPct", op: "lt", value: "10" }), role)), "accepted");
  });

  it("amounts for warehouse staff", () => {
    const total = rules({ field: "total", op: "gt", value: "1" });
    assert.equal(problem(() => checkSearch("orders", "main", total, "warehouse_staff")), "forbidden@rules.0");
    assert.equal(problem(() => checkSearch("orders", "main", { sort: { by: "total", dir: "asc" } }, "warehouse_staff")), "forbidden@sort");
    assert.equal(problem(() => checkSearch("shipments", "main", rules({ field: "codAmount", op: "gt", value: "1" }), "warehouse_staff")), "forbidden@rules.0");
    assert.equal(problem(() => checkSearch("orders", "main", total, "viewer")), "accepted");
    assert.equal(problem(() => checkSearch("quotations", "main", { filters: { needsApproval: ["true"] } }, "sales_rep")), "forbidden@filters.needsApproval");
  });

  it("every money or cost name in the registry says who may use it", () => {
    for (const key of LIST_KEYS) {
      for (const [view, def] of Object.entries(LISTS[key].views)) {
        for (const kind of ["fields", "groups", "sorts"]) {
          for (const [name, entry] of Object.entries(def[kind])) {
            if (!/total|cost|margin|amount|balance|payout|outstanding|limit|variance/i.test(name)) continue;
            assert.ok(entry.needs, `${key}/${view} ${kind}.${name}`);
          }
        }
        assert.ok(def.sorts[def.defaultSort.by], `${key}/${view} default sort`);
        assert.equal(listDef(key, view), def);
      }
    }
  });

  it("answers with typed errors", async () => {
    assert.deepEqual(searchFailure(new SearchForbiddenError("rules.0")), { ok: false, error: "forbidden", detail: "search_field" });
    assert.deepEqual(searchFailure(new SearchInputError("unknown_field", "rules.0")), { ok: false, error: "invalid_input", fieldErrors: { "rules.0": ["unknown_field"] } });
    assert.equal(searchFailure(new Error("x")), null);
    assert.equal(searchFailureResponse(new SearchForbiddenError("sort"), {}).status, 403);
    assert.equal(searchFailureResponse(new SearchInputError("shape", "q"), {}).status, 400);
  });
});

describe("search to SQL", () => {
  const def = {
    permission: "orders.view",
    filters: { status: { kind: "enum", values: ["a", "b"] }, late: { kind: "flag" }, day: { kind: "date" } },
    fields: { name: { type: "text" }, total: { type: "number" }, day: { type: "date" } },
    groups: { name: { kind: "value" }, day: { kind: "date" } }, sorts: { day: {}, name: {} }, defaultSort: { by: "day", dir: "desc" },
  };
  const binding = {
    from: sql`t`, root: sql`t`, base: sql`t.live or t.x`, q: (like) => sql`t.name ilike ${like}`,
    filters: { status: oneOf(sql`t.status`), late: flagIs(sql`t.late`), day: { at: sql`t.at` } },
    fields: { name: sql`t.name`, total: sql`t.total`, day: { on: sql`t.day` } },
    groups: { name: { key: textKey(sql`t.name`) }, day: { at: sql`t.at` } }, sorts: { day: sql`t.at`, name: sql`t.name` }, tie: sql`t.id`,
  };
  const text = (part) => {
    const q = new PgDialect().sqlToQuery(part);
    return [q.sql.replace(/\s+/g, " "), q.params];
  };
  const state = (extra) => ({ view: "main", q: null, filters: {}, rules: [], groupBy: [], sort: null, ...extra });

  it("ORs the values of one filter and ANDs filters, rules and the list's own condition", () => {
    assert.deepEqual(text(searchWhere(def, binding, state({ filters: { status: ["a", "b"], late: ["true"] }, rules: [{ field: "total", op: "between", value: ["1", "2"] }, { field: "name", op: "contains", value: "50%_\\" }] }), "UTC")), [
      "(t.tenant_id = (select app.current_tenant_id())) and (t.live or t.x) and (t.status in ($1, $2)) and (t.late) and (t.total between $3::numeric and $4::numeric) and (t.name ilike $5)",
      ["a", "b", "1", "2", "%50\\%\\_\\\\%"],
    ]);
  });

  it("keeps what was typed out of the SQL text", () => {
    const evil = "'; drop table t; --";
    for (const op of OPS_BY_TYPE.text.filter((o) => o !== "is_empty")) {
      const [query, params] = text(searchWhere(def, binding, state({ q: evil, rules: [{ field: "name", op, value: evil }], groupBy: ["name"] }), evil, [evil]));
      assert.ok(!query.includes("drop"), query);
      assert.ok(params.length >= 3);
    }
  });

  it("counts whole days in the workspace's time zone", () => {
    const [query, params] = text(searchWhere(def, binding, state({ filters: { day: ["2026-01-01..2026-01-31"] }, rules: [{ field: "day", op: "lte", value: "2026-01-05" }] }), "Asia/Kolkata"));
    assert.match(query, /t\.at >= \(\(\$1::date\)::timestamp at time zone \$2::text\) and t\.at < \(\(\$3::date \+ 1\)::timestamp at time zone \$4::text\)/);
    assert.match(query, /t\.day < \$5::date \+ \$6::integer/);
    assert.deepEqual(params, ["2026-01-01", "Asia/Kolkata", "2026-01-31", "Asia/Kolkata", "2026-01-05", 1]);
  });

  it("opens the group without a value, and sorts with a unique last column", () => {
    assert.match(text(searchWhere(def, binding, state({ groupBy: ["name"] }), "UTC", [null]))[0], /is not distinct from \$1::text\)$/);
    assert.equal(text(searchOrder(def, binding, state({})))[0], "order by t.at desc, t.id");
    assert.equal(text(searchOrder(def, binding, state({ sort: { by: "name", dir: "asc" } })))[0], "order by t.name asc nulls last, t.id");
  });
});

describe("favourites input", () => {
  const base = { listKey: "orders", name: "  Late  ", search: { filters: { sla: ["overdue"] } } };
  it("trims the name and refuses owners, workspaces and long names", () => {
    const ok = savedSearchCreateSchema.parse(base);
    assert.deepEqual([ok.name, ok.view, ok.isShared, ok.isDefault], ["Late", "main", false, false]);
    for (const bad of [{ ...base, name: "  " }, { ...base, name: "x".repeat(81) }, { ...base, listKey: "users" }, { ...base, tenantId: id(1) }, { ...base, ownerUserId: id(1) }, { ...base, search: { sql: "x" } }]) {
      assert.equal(savedSearchCreateSchema.safeParse(bad).success, false, JSON.stringify(bad));
    }
    assert.equal(savedSearchUpdateSchema.safeParse({ id: id(1), expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }).success, false, "nothing to change");
    assert.equal(savedSearchUpdateSchema.safeParse({ id: id(1), name: "x" }).success, false, "needs the version it was read at");
  });
});
