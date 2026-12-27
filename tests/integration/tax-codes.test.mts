/**
 * Integration: tax codes on products (save, CSV import, bulk change, filter, shell count) and the lock that
 * keeps a code from being removed while it is assigned. Real Supabase sessions; restores Tenant #1's profile.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it, mock } from "node:test";

import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.78" }) },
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
const LOCK_KEY = `tax_codes:${TENANT_ONE}`;
const CSV_HEADER = "sku,name,category,barcode,unit_of_measure,cost_price,mrp,selling_price,tax_code,weight_kg,warehouse_code,stock_qty,reason";

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for setup, looking at rows and holding locks; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 3, prepare: false });

const settings = await import("@/app/(dashboard)/settings/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const { getTaxRates } = await import("@/lib/tax/queries");
const { exportProductsCsv, listCatalogFacets, listProducts } = await import("@/lib/catalog/queries");
const { getShellData } = await import("@/lib/tenant/queries");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Config = Record<string, unknown>;
type Row = { id: string; sku: string; tax_code: string | null; tax_profile_id: string | null; updated_at: Date };
let profile: { id: string; config: Config };
const jars = new Map<string, typeof requestState.jar>();
const as = (key: string) => {
  requestState.jar = jars.get(key)!;
};
const setRates = (rates: Record<string, string>) =>
  owner`update public.tax_profiles set config = ${owner.json({ ...profile.config, default_rate: "18", rates } as never)} where id = ${profile.id}`;
const sku = (label: string) => `TC-${RUN}-${label}`;
const find = async (label: string) =>
  (await owner<Row[]>`
    select id, sku, tax_code, tax_profile_id, updated_at from public.products
    where tenant_id = ${TENANT_ONE} and sku = ${sku(label)}`)[0];
const get = async (label: string) => {
  const row = await find(label);
  assert.ok(row, label);
  return row;
};
/** A product the current rules would refuse: written directly, as an older import would have left it. */
const plant = async (label: string, taxCode: string | null, taxProfileId: string | null = null) => {
  await owner`
    insert into public.products (tenant_id, sku, name, selling_price, tax_code, tax_profile_id)
    values (${TENANT_ONE}, ${sku(label)}, ${`Tax ${label}`}, 100, ${taxCode}, ${taxProfileId})`;
  return get(label);
};
const edit = (row: Row, patch: Partial<Parameters<typeof catalog.updateProductAction>[0]>) =>
  catalog.updateProductAction({
    productId: row.id,
    expectedUpdatedAt: row.updated_at.toISOString(),
    sku: row.sku,
    name: "Edited",
    sellingPrice: "100",
    taxCode: row.tax_code,
    taxProfileId: row.tax_profile_id,
    ...patch,
  });
const bulk = (rows: Row[], taxCode: string | null) =>
  catalog.setProductTaxCodesAction({
    taxCode,
    products: rows.map((r) => ({ productId: r.id, expectedUpdatedAt: r.updated_at.toISOString() })),
  });
const csvForm = (rows: string[], key?: string) => {
  const form = new FormData();
  form.set("file", new File([[CSV_HEADER, ...rows].join("\r\n")], "tax.csv", { type: "text/csv" }));
  if (key) form.set("idempotencyKey", key);
  return form;
};
const audits = async (action: string) =>
  owner<{ entity_id: string | null; old_values: Config; new_values: Config }[]>`
    select entity_id, old_values, new_values from public.audit_logs
    where tenant_id = ${TENANT_ONE} and action = ${action} order by created_at`;
const refusedCode = (r: { ok: boolean; error?: string; fieldErrors?: Record<string, string[] | undefined> }) =>
  assert.deepEqual([r.ok, r.error, r.fieldErrors], [false, "invalid_input", { taxCode: ["unknown_tax_code"] }]);

/** Runs `work` in an owner transaction that stays open until release(). */
async function openTx(work: (tx: postgres.TransactionSql) => Promise<unknown>): Promise<() => Promise<void>> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let ready!: () => void;
  let failed!: (err: unknown) => void;
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  const done = owner.begin(async (tx) => {
    await work(tx);
    ready();
    await gate;
  });
  done.catch(failed);
  await started;
  return async () => {
    release();
    await done;
  };
}
/** Until a backend really waits for an advisory lock (no guessing with sleeps). */
async function untilLockWait(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const [r] = await owner<{ n: number }[]>`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`;
    if (r!.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("nothing waited for the tax code lock");
}

describe("tax codes on products", () => {
  before(async () => {
    const creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    for (const key of ["admin", "ops", "sales", "viewer"]) {
      const c = creds.get(key)!;
      jars.set(key, await signInJar(c.email, c.password));
    }
    const [row] = await owner<{ id: string; config: Config }[]>`
      select id, config from public.tax_profiles where tenant_id = ${TENANT_ONE} and is_default order by created_at limit 1`;
    assert.ok(row);
    profile = row;
  });
  beforeEach(async () => {
    await setRates({ GST5: "5", GST12: "12" });
    as("ops");
  });
  after(async () => {
    if (profile) {
      await owner`update public.tax_profiles set config = ${owner.json(profile.config as never)} where id = ${profile.id}`;
      await owner`update public.products set deleted_at = now() where tenant_id = ${TENANT_ONE} and sku like ${`TC-${RUN}%`} and deleted_at is null`;
    }
    await owner.end();
    await getClient().end({ timeout: 1 });
  });

  it("operations can create and edit with a known code; a new unknown code is refused", async () => {
    const created = await catalog.createProductAction({ sku: sku("A"), name: "A", sellingPrice: "100", taxCode: "gst5" });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal((await get("A")).tax_code, "GST5", "stored the way the workspace spells it");
    refusedCode(await catalog.createProductAction({ sku: sku("A2"), name: "A2", sellingPrice: "100", taxCode: "NOPE" }));
    assert.equal(await find("A2"), undefined);

    const saved = await edit(await get("A"), { taxCode: "GST12" });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const now = await get("A");
    assert.equal(now.tax_code, "GST12");
    assert.equal(saved.ok && saved.data.updatedAt, now.updated_at.toISOString(), "the next save can use the returned version");
    refusedCode(await edit(now, { taxCode: "NOPE" }));
    assert.equal((await get("A")).tax_code, "GST12");
  });

  it("an old unknown code and a hidden tax profile survive other edits", async () => {
    const old = await plant("OLD", "OLDVAT", profile.id);
    const r = await edit(old, { name: "New name" });
    assert.equal(r.ok, true, JSON.stringify(r));
    const now = await get("OLD");
    assert.deepEqual([now.tax_code, now.tax_profile_id], ["OLDVAT", profile.id]);
    refusedCode(await edit(now, { taxCode: "OLDVAT2" }));
    assert.equal((await edit(now, { taxCode: null })).ok, true, "clearing it is always possible");
  });

  it("CSV: a new SKU with an unknown code rejects the file; existing SKUs are not judged", async () => {
    const line = (label: string, code: string, stock = "") => `${sku(label)},Csv ${label},,,,,,50,${code},,,${stock},`;
    const bad = [line("C1", "gst5"), line("C2", "NOPE")];
    const preview = await catalog.previewCatalogImportAction(csvForm(bad));
    assert.ok(preview.ok, JSON.stringify(preview));
    assert.deepEqual([preview.data.summary.create, preview.data.summary.errors], [1, 1]);
    assert.deepEqual(preview.data.rows.find((r) => r.sku === sku("C2"))?.errors, [{ field: "tax_code", code: "unknown_tax_code" }]);

    const key = `csv:tc-${randomUUID()}`;
    const rejected = await catalog.commitCatalogImportAction(csvForm(bad, key));
    assert.ok(rejected.ok, JSON.stringify(rejected));
    assert.equal(rejected.data.status, "rejected");
    assert.equal(await find("C1"), undefined, "all rows or none");

    const good = [line("C1", "gst5"), line("OLD", "NOPE")];
    const goodKey = `csv:tc-${randomUUID()}`;
    const done = await catalog.commitCatalogImportAction(csvForm(good, goodKey));
    assert.equal(done.ok && done.data.status, "committed", JSON.stringify(done));
    assert.ok(await find("C1"));
    // The code is gone when the same request is retried: it still replays instead of failing.
    await setRates({ GST12: "12" });
    const again = await catalog.commitCatalogImportAction(csvForm(good, goodKey));
    assert.equal(again.ok && again.data.status, "replayed", JSON.stringify(again));
  });

  it("bulk: one audited change, all or nothing, and only for catalog managers", async () => {
    const rows = [await plant("B1", null), await plant("B2", "OLDVAT"), await plant("B3", "GST5")];
    const counted = (await audits("catalog.tax_code_bulk_set")).length;
    for (const key of ["sales", "viewer"]) {
      as(key);
      const r = await bulk(rows, "GST5");
      assert.equal(!r.ok && r.error, "forbidden", key);
    }
    as("ops");
    refusedCode(await bulk(rows, "NOPE"));
    const stale = await bulk([rows[0]!, { ...rows[1]!, updated_at: new Date(0) }], "GST5");
    assert.equal(!stale.ok && stale.error, "stale");
    const missing = await bulk([rows[0]!, { ...rows[1]!, id: randomUUID() }], "GST5");
    assert.equal(!missing.ok && missing.error, "not_found");
    // Another workspace with its own product, seeded here so this check always runs.
    const otherTenant = randomUUID();
    try {
      await owner`insert into public.tenants (id, slug, name, country_code, base_currency) values (${otherTenant}, ${`tc-${RUN.toLowerCase()}`}, 'Other workspace', 'IN', 'INR')`;
      const [foreign] = await owner<Row[]>`
        insert into public.products (tenant_id, sku, name, selling_price, tax_code) values (${otherTenant}, ${sku("FOREIGN")}, 'Not ours', 100, 'OLDVAT')
        returning id, sku, tax_code, tax_profile_id, updated_at`;
      assert.ok(foreign);
      const cross = await bulk([rows[0]!, foreign], "GST5");
      assert.equal(!cross.ok && cross.error, "not_found", "another workspace's product does not exist here");
      const [untouched] = await owner<Row[]>`select tax_code, updated_at from public.products where id = ${foreign.id}`;
      assert.deepEqual([untouched!.tax_code, untouched!.updated_at], ["OLDVAT", foreign.updated_at]);
    } finally {
      await owner`delete from public.products where tenant_id = ${otherTenant}`;
      await owner`delete from public.tenants where id = ${otherTenant}`;
    }
    assert.deepEqual([(await get("B1")).tax_code, (await get("B2")).tax_code], [null, "OLDVAT"], "nothing was half-written");
    assert.equal((await audits("catalog.tax_code_bulk_set")).length, counted);

    const r = await bulk(rows, "gst5");
    assert.deepEqual(r, { ok: true, data: { updated: 2 } }, "B3 already had it");
    const log = (await audits("catalog.tax_code_bulk_set")).slice(counted);
    assert.equal(log.length, 1);
    const codes = (v: Config) => Object.fromEntries((v.products as { sku: string; tax_code: string | null }[]).map((p) => [p.sku, p.tax_code]));
    assert.deepEqual(codes(log[0]!.old_values), { [sku("B1")]: "", [sku("B2")]: "OLDVAT" });
    assert.deepEqual(codes(log[0]!.new_values), { [sku("B1")]: "GST5", [sku("B2")]: "GST5" });
    const cleared = await bulk([await get("B1")], null);
    assert.equal(cleared.ok && cleared.data.updated, 1);
  });

  it("overlapping bulk saves in opposite order do not deadlock", async () => {
    const rows = [await get("B1"), await get("B2"), await get("B3")];
    const both = await Promise.all([bulk(rows, "GST12"), bulk([...rows].reverse(), "GST5")]);
    // One wins; the other then sees newer versions and is refused as stale.
    assert.deepEqual(both.map((r) => (r.ok ? "ok" : r.error)).sort(), ["ok", "stale"]);
  });

  it("filter, facets, export and the shell count agree, and the count is only for people who can fix it", async () => {
    await plant("F1", "OLDVAT");
    await plant("F2", "gst12");
    await plant("F3", null);
    const skus = async (tax: string) => (await listProducts({ q: `TC-${RUN}-F`, tax, pageSize: 100 })).rows.map((r) => r.sku);
    assert.deepEqual(await skus("unknown"), [sku("F1")]);
    assert.deepEqual(await skus("code:GST12"), [sku("F2")]);
    assert.deepEqual(await skus("none"), [sku("F3")]);
    assert.equal((await exportProductsCsv({ q: `TC-${RUN}-F`, tax: "unknown" })).rowCount, 1);
    const facets = await listCatalogFacets();
    assert.deepEqual(facets.tax, { usesCodes: true, isGst: true, defaultRate: "18", codes: [{ code: "GST5", rate: "5" }, { code: "GST12", rate: "12" }] });

    const total = (await listProducts({ tax: "unknown", pageSize: 1 })).total;
    assert.ok(total >= 1);
    for (const [key, expected] of [["admin", total], ["ops", total], ["sales", 0], ["viewer", 0]] as const) {
      as(key);
      assert.equal((await getShellData({ countUnknownTax: true })).unknownTaxProducts, expected, key);
    }
    as("admin");
    assert.equal((await getShellData()).unknownTaxProducts, 0, "pages that do not show the banner do not count");
    await setRates({ GST5: "5", GST12: "12", OLDVAT: "3" });
    assert.deepEqual(await skus("unknown"), [], "adding the code clears it");
  });

  it("removing a code waits for a save that is assigning it, then sees it in use", async () => {
    const target = await plant("R1", null);
    await setRates({ GST5: "5", LAST: "12" });
    as("admin");
    const stamp = (await getTaxRates())!.updatedAt;
    const commit = await openTx(async (tx) => {
      await tx`select pg_advisory_xact_lock_shared(hashtextextended(${LOCK_KEY}, 0))`;
      await tx`update public.products set tax_code = 'LAST' where id = ${target.id}`;
    });
    const removal = settings.updateTaxRatesAction({ expectedUpdatedAt: stamp, defaultRate: "18", codes: [{ code: "GST5", rate: "5" }] });
    await untilLockWait();
    await commit();
    const r = await removal;
    assert.deepEqual(!r.ok && [r.error, r.detail], ["tax_code_in_use", "LAST: 1"]);
  });

  it("assigning a code waits for its removal, then is refused everywhere; saves never wait for each other", async () => {
    const target = await plant("R2", null);
    const attempts: [string, () => Promise<{ ok: boolean }>][] = [
      ["create", () => catalog.createProductAction({ sku: sku("R3"), name: "R3", sellingPrice: "1", taxCode: "GST12" })],
      ["update", () => edit(target, { taxCode: "GST12" })],
      ["bulk", () => bulk([target], "GST12")],
      ["csv", () => catalog.commitCatalogImportAction(csvForm([`${sku("R4")},R4,,,,,,50,GST12,,,,`], `csv:tc-${randomUUID()}`))],
    ];
    for (const [name, attempt] of attempts) {
      await setRates({ GST5: "5", GST12: "12" });
      const commit = await openTx(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${LOCK_KEY}, 0))`;
        await tx`update public.tax_profiles set config = config #- '{rates,GST12}' where id = ${profile.id}`;
      });
      const pending = attempt();
      await untilLockWait();
      await commit();
      const r = (await pending) as { ok: boolean; data?: { status?: string } };
      if (name === "csv") assert.equal(r.data?.status, "rejected", JSON.stringify(r));
      else refusedCode(r);
    }
    assert.equal((await get("R2")).tax_code, null);
    assert.deepEqual([await find("R3"), await find("R4")], [undefined, undefined]);

    const release = await openTx((tx) => tx`select pg_advisory_xact_lock_shared(hashtextextended(${LOCK_KEY}, 0))`);
    try {
      const r = await edit(await get("R2"), { taxCode: "GST5" });
      assert.equal(r.ok, true, `another save in progress does not block this one: ${JSON.stringify(r)}`);
    } finally {
      await release();
    }
  });
});
