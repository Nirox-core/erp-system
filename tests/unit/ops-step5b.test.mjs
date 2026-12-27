/** Ops Step 5B: what the search panel offers each role, what its buttons change, and that every name on screen has words. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { publicMessages } from "../../lib/i18n/public-messages.ts";
import { DATE_BUCKETS, LISTS, listDef } from "../../lib/search/registry.ts";
import { checkSearch, OPS_BY_TYPE, rawParams, searchFromParams, searchToParams } from "../../lib/search/state.ts";
import {
  addRule, clearSearch, definitionOf, fieldMessage, formatPeriod, isBareList, listParams, nextSort, offeredFields, offeredFilters, offeredGroups, opMessage, sameSearch, setFilter,
  toggleFilter, toggleGroup, valueMessage,
} from "../../lib/search/ui.ts";

const messages = JSON.parse(readFileSync(new URL("../../messages/en.json", import.meta.url), "utf8"));
const text = (key) => key.split(".").reduce((at, part) => at?.[part], messages);
const views = Object.entries(LISTS).flatMap(([listKey, { views }]) => Object.entries(views).map(([view, def]) => ({ listKey, view, def })));
const read = (query, listKey = "orders", view = "main") => checkSearch(listKey, view, searchFromParams(listKey, view, rawParams(new URLSearchParams(query))), "tenant_admin");
const keys = (entries) => entries.map(([key]) => key);

describe("words", () => {
  for (const { listKey, view, def } of views) {
    it(`${listKey}/${view}: every filter, field, group and fixed value has a message`, () => {
      const missing = [];
      const names = new Set([...Object.keys(def.filters).filter((k) => !def.filters[k].inactive), ...Object.keys(def.fields), ...Object.keys(def.groups)]);
      for (const name of names) if (typeof text(fieldMessage(listKey, view, name)) !== "string") missing.push(name);
      for (const [name, f] of Object.entries(def.filters)) {
        if (f.kind !== "enum" || f.inactive) continue;
        for (const value of f.values) {
          const key = valueMessage(listKey, view, name, value);
          if (!key || typeof text(key) !== "string") missing.push(`${name}=${value} (${key})`);
        }
      }
      assert.deepEqual(missing, []);
    });
  }
  it("operators, periods and problems", () => {
    for (const [type, ops] of Object.entries(OPS_BY_TYPE)) for (const op of ops) assert.equal(typeof text(opMessage(type, op)), "string", `${type} ${op}`);
    for (const bucket of DATE_BUCKETS) assert.equal(typeof messages.search.bucket[bucket], "string");
    assert.deepEqual(Object.keys(messages.search.blocked).sort(), ["forbidden", "outdated"]);
    assert.equal(formatPeriod("orderDate:month", "2026-02-01", "en"), "February 2026");
    assert.equal(formatPeriod("orderDate:day", "nonsense", "en"), "nonsense");
  });
  it("two fields of one list never have the same name", () => {
    for (const { listKey, view, def } of views) {
      const words = Object.keys(def.fields).map((name) => text(fieldMessage(listKey, view, name)));
      assert.equal(new Set(words).size, words.length, `${listKey}/${view}: ${words}`);
    }
  });
  it("stay out of the pages buyers open", () => {
    assert.equal("search" in publicMessages(messages), false);
  });
});

describe("what a role is offered", () => {
  const items = definitionOf("catalog_items", "main");
  const orders = definitionOf("orders", "main");
  it("no cost, margin or amounts without the permission", () => {
    for (const cost of ["costPrice", "purchaseCost", "marginPct"]) {
      assert.ok(keys(offeredFields(items, "tenant_admin")).includes(cost));
      for (const role of ["warehouse_staff", "sales_rep", "viewer"]) assert.ok(!keys(offeredFields(items, role)).includes(cost), `${role} ${cost}`);
    }
    assert.ok(keys(offeredFields(orders, "viewer")).includes("total"));
    assert.ok(!keys(offeredFields(orders, "warehouse_staff")).includes("total"));
  });
  it("nothing the server would refuse, on any list", () => {
    for (const { listKey, view, def } of views) {
      for (const role of ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"]) {
        const { quick, custom } = offeredGroups(def, role);
        for (const entry of [...quick, ...custom]) assert.doesNotThrow(() => checkSearch(listKey, view, { groupBy: [entry] }, role), `${listKey} ${role} ${entry}`);
        for (const [field] of offeredFields(def, role)) {
          const [op] = OPS_BY_TYPE[def.fields[field].type];
          assert.ok("state" in addRule(listKey, read("", listKey, view), { field, op, value: { text: "a", number: "1", date: "2026-01-01" }[def.fields[field].type] }, role), `${listKey} ${role} ${field}`);
        }
      }
    }
  });
  it("a filter of a later step is not offered", () => assert.ok(!keys(offeredFilters(orders, "tenant_admin")).includes("labelStatus")));
  it("every grouping is either quick or custom, once", () => {
    for (const { def } of views) {
      const { quick, custom } = offeredGroups(def, "tenant_admin");
      const all = [...quick, ...custom];
      assert.equal(new Set(all).size, all.length);
      assert.equal(all.length, Object.values(def.groups).reduce((n, g) => n + (g.kind === "date" ? DATE_BUCKETS.length : 1), 0));
    }
  });
});

describe("changes", () => {
  it("one old value and several new ones are the same filter", () => {
    assert.deepEqual(read("status=confirmed").filters.status, ["confirmed"]);
    const two = toggleFilter(read("status=confirmed"), "status", "pending");
    assert.deepEqual(two.filters.status, ["confirmed", "pending"]);
    assert.equal(searchToParams("orders", two).get("status"), "confirmed,pending");
    assert.deepEqual(toggleFilter(two, "status", "confirmed").filters.status, ["pending"]);
    assert.equal("status" in setFilter(two, "status", []).filters, false);
  });
  it("groups: two levels, a third is not added", () => {
    const two = toggleGroup(toggleGroup(read(""), "status"), "channel");
    assert.deepEqual(two.groupBy, ["status", "channel"]);
    assert.equal(toggleGroup(two, "store"), two);
    assert.deepEqual(toggleGroup(two, "status").groupBy, ["channel"]);
  });
  it("sorting: rising, then falling; from the order the list already has", () => {
    const def = listDef("orders", "main");
    assert.deepEqual(nextSort(def, read(""), "orderDate"), { by: "orderDate", dir: "asc" });
    assert.deepEqual(nextSort(def, read("sort=total&dir=asc"), "total"), { by: "total", dir: "desc" });
    assert.deepEqual(nextSort(def, read("sort=total&dir=desc"), "customerName"), { by: "customerName", dir: "asc" });
  });
  it("a custom filter is added once, or says why not", () => {
    const rule = { field: "total", op: "gte", value: "300" };
    const one = addRule("orders", read(""), rule, "viewer").state;
    assert.equal(one.rules.length, 1);
    assert.equal(addRule("orders", one, rule, "viewer").state, one);
    assert.deepEqual(addRule("orders", one, { ...rule, value: "abc" }, "viewer"), { problem: "invalid_value" });
    assert.deepEqual(addRule("orders", read(""), rule, "warehouse_staff"), { problem: "forbidden" });
    let full = read("");
    for (let i = 0; i < 10; i += 1) full = addRule("orders", full, { ...rule, value: String(i) }, "viewer").state;
    assert.deepEqual(addRule("orders", full, rule, "viewer"), { problem: "too_many_rules" });
  });
});

describe("the URL", () => {
  it("only a list opened from the menu starts with the default favourite", () => {
    for (const bare of [{}, { section: "items" }, { segment: "lead" }, { view: "table" }, { q: "" }]) assert.equal(isBareList(bare), true, JSON.stringify(bare));
    for (const asked of [{ status: "confirmed" }, { q: "x" }, { page: "2" }, { orderId: "1" }, { new: "1" }, { all: "1" }, { groupBy: "status" }]) assert.equal(isBareList(asked), false, JSON.stringify(asked));
  });
  it("a new search keeps the page's own parameters and drops the page number and ledger cursor", () => {
    const next = listParams(new URLSearchParams("orderId=7&page=3&beforeSeq=9&pageSize=50&status=pending"), "orders", read("status=confirmed"));
    assert.equal(next.get("orderId"), "7");
    assert.equal(next.get("pageSize"), "50");
    assert.equal(next.get("status"), "confirmed");
    assert.equal(next.has("page") || next.has("beforeSeq"), false);
  });
  it("clearing everything is remembered, so the default does not come back", () => {
    const cleared = listParams(new URLSearchParams("status=pending"), "orders", clearSearch(read("status=pending&q=x&groupBy=status")));
    assert.equal(cleared.toString(), "all=1");
    assert.equal(isBareList(rawParams(cleared)), false);
    assert.equal(listParams(cleared, "orders", read("status=pending")).has("all"), false);
  });
  it("a favourite is recognised as the search that is on", () => {
    assert.equal(sameSearch("orders", read("status=pending,confirmed"), read("status=pending&status=confirmed")), true);
    assert.equal(sameSearch("orders", read("status=pending"), read("status=confirmed")), false);
  });
});
