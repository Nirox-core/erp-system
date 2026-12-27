/**
 * Integration, Ops Step 5B: the reads behind the list pages. Default favourites, the deal board, refusals, and who may read option lists.
 * Adds marked CRM rows to Tenant #1 and removes them again.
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
const TAG = `S5B-${RUN}`;

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for setup and for looking at rows; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 2, prepare: false });

const { listSavedSearchesAction, saveSavedSearchAction, setDefaultSavedSearchAction } = await import("@/app/(dashboard)/search/actions");
const { defaultSearch } = await import("@/lib/search/saved-searches");
const { loadList, openDefault } = await import("@/lib/search/page");
const { DEAL_LIST, getDealPipeline, LEAD_LIST } = await import("@/lib/crm/queries");
const { ORDER_LIST } = await import("@/lib/orders/queries");
const { getCatalogMeta } = await import("@/lib/catalog/queries");
const { listSupplierCurrencies } = await import("@/lib/procurement/queries");
const { getFreightRow, listSettlementChannels } = await import("@/lib/reconciliation/queries");
const { closeAnonymousPools } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as { seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]> };

const jars = new Map<string, typeof requestState.jar>();
const as = (user: string) => {
  requestState.jar = jars.get(user)!;
};
const goes = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as Error).message;
  }
};

describe("ops step 5B: what the list pages read (real sessions, real DB)", () => {
  before(async () => {
    for (const u of await devUsers.seedDevUsers()) if (u.key !== "newbie") jars.set(u.key, await signInJar(u.email, u.password));
    const [lead] = await owner<{ id: string }[]>`insert into public.crm_leads (tenant_id, title, source, status) values (${TENANT_ONE}, ${`${TAG} lead`}, 'phone', 'new') returning id`;
    for (const [i, [stage, amount]] of ([["qualification", 100], ["qualification", 200], ["won", 400]] as const).entries()) {
      await owner`insert into public.crm_deals (tenant_id, name, stage, amount, currency, lead_id) values (${TENANT_ONE}, ${`${TAG} deal ${i + 1}`}, ${stage}, ${amount}, 'INR', ${lead!.id})`;
    }
  });
  after(async () => {
    await owner`delete from public.saved_searches where tenant_id = ${TENANT_ONE} and name like ${`${TAG}%`}`;
    await owner`delete from public.crm_deals where tenant_id = ${TENANT_ONE} and name like ${`${TAG}%`}`;
    await owner`delete from public.crm_leads where tenant_id = ${TENANT_ONE} and title like ${`${TAG}%`}`;
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
    await owner.end();
  });

  it("a default favourite opens the bare list of its owner only, keeps the tab, and never overrides a link", async () => {
    as("sales");
    const saved = await saveSavedSearchAction({ listKey: "crm", view: "deals", name: `${TAG} mine`, search: { filters: { stage: ["qualification"] } }, isDefault: true, isShared: false });
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.deepEqual((await defaultSearch("crm", "deals"))?.filters, { stage: ["qualification"] });
    assert.equal(await defaultSearch("crm", "leads"), null, "another table of the same area");
    assert.equal(await goes(() => openDefault("crm", "deals", {}, "/crm/deals")), "redirect:/crm/deals?stage=qualification");
    assert.equal(await goes(() => openDefault("crm", "deals", { view: "table" }, "/crm/deals")), "redirect:/crm/deals?stage=qualification&view=table");
    for (const asked of [{ stage: "won" }, { all: "1" }, { deal: "x" }, { page: "2" }]) assert.equal(await goes(() => openDefault("crm", "deals", asked, "/crm/deals")), null, JSON.stringify(asked));
    as("admin");
    assert.equal(await defaultSearch("crm", "deals"), null, "a colleague");
    as("sales");
    const listed = await listSavedSearchesAction("crm");
    assert.ok(listed.ok, JSON.stringify(listed));
    const row = listed.data.find((s) => s.name === `${TAG} mine`)!;
    const off = await setDefaultSavedSearchAction({ id: row.id, expectedUpdatedAt: row.updatedAt, isDefault: false });
    assert.ok(off.ok, JSON.stringify(off));
    assert.equal(await defaultSearch("crm", "deals"), null);
  });

  it("the deal board holds the deals of the search, and its totals are those of the same deals", async () => {
    as("admin");
    const board = await getDealPipeline({ q: TAG });
    assert.deepEqual(board.deals.map((d) => [d.name.slice(-1), d.leadSource]).sort(), [["1", "phone"], ["2", "phone"], ["3", "phone"]]);
    const stage = (name: string) => board.stages.find((s) => s.stage === name)!;
    assert.deepEqual([stage("qualification").count, Number(stage("qualification").totals[0]!.amount)], [2, 300]);
    const won = await getDealPipeline({ q: TAG, filters: { stage: ["won"] } });
    assert.deepEqual([won.deals.length, won.stages.find((s) => s.stage === "qualification")!.count], [1, 0]);
    const table = await loadList(DEAL_LIST, { q: TAG, view: "table" }, { role: "tenant_admin" });
    assert.equal(table.list?.total, 3);
  });

  it("a page's list: rows or group headers, and a refusal instead of an error", async () => {
    as("admin");
    const rows = await loadList(LEAD_LIST, { q: TAG }, { role: "tenant_admin" });
    assert.deepEqual([rows.list?.total, rows.list?.groups], [1, null]);
    const grouped = await loadList(LEAD_LIST, { q: TAG, groupBy: "status" }, { role: "tenant_admin" });
    assert.deepEqual([grouped.list?.rows.length, grouped.list?.groups?.groups.map((g) => [g.key, g.count])], [0, [["new", 1]]]);
    assert.equal((await loadList(ORDER_LIST, { status: "nonsense" }, { role: "tenant_admin" })).refused, "invalid");
    as("warehouse");
    assert.equal((await loadList(ORDER_LIST, { sort: "total" }, { role: "warehouse_staff" })).refused, "forbidden");
    // The role that is passed in only draws the page: a wrong one opens nothing.
    assert.equal((await loadList(ORDER_LIST, { sort: "total" }, { role: "tenant_admin" })).refused, "forbidden");
  });

  it("option lists and single rows ask for the permission of their page", async () => {
    as("admin");
    assert.ok(Array.isArray(await listSupplierCurrencies()));
    assert.ok(Array.isArray(await listSettlementChannels()));
    assert.equal(await getFreightRow("00000000-0000-4000-8000-000000000001"), null);
    assert.ok((await getCatalogMeta()).currency);
    as("sales");
    for (const [name, run] of [["currencies", listSupplierCurrencies], ["channels", listSettlementChannels], ["freight", () => getFreightRow("00000000-0000-4000-8000-000000000001")]] as const) {
      assert.notEqual(await goes(run), null, name);
    }
  });
});
