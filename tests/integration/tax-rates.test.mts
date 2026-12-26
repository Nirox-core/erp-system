/**
 * Integration: Settings -> Tax rates against the local stack with real Supabase sessions (only Next's
 * request plumbing is stubbed). Restores Tenant #1's tax profile afterwards.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.77" }),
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
const RUN = Date.now().toString(36).toUpperCase();
const CODE = `T${RUN}`;

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };
await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
/** Migration owner, for looking across tenants and restoring; the code under test never uses it. */
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false });

const settings = await import("@/app/(dashboard)/settings/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const { getTaxRates } = await import("@/lib/tax/queries");
const { SettingsForbiddenError } = await import("@/lib/tenant/queries");
const { getClient } = await import("@/lib/db/pool");
const { listWarehouses } = await import("@/lib/catalog/queries");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Profile = { id: string; tenant_id: string; config: Record<string, unknown>; updated_at: Date };
const profiles = () => owner<Profile[]>`select id, tenant_id, config, updated_at from public.tax_profiles order by id`;
const mine = async () => {
  const [row] = await owner<Profile[]>`
    select id, tenant_id, config, updated_at from public.tax_profiles
    where tenant_id = ${TENANT_ONE} and is_default order by created_at limit 1`;
  assert.ok(row);
  return row;
};
const audits = async () =>
  (await owner<{ n: number }[]>`
    select count(*)::int as n from public.audit_logs
    where tenant_id = ${TENANT_ONE} and action = 'tax_profile.updated'`)[0]!.n;

let original: Profile;
const jars = new Map<string, typeof requestState.jar>();
const as = (key: string) => {
  requestState.jar = jars.get(key)!;
};
const save = async (defaultRate: string, codes: { code: string; rate: string; category?: "nil_rated" | "exempt" | "non_gst" }[]) =>
  settings.updateTaxRatesAction({ expectedUpdatedAt: (await getTaxRates())!.updatedAt, defaultRate, codes });

describe("settings: tax rates", () => {
  before(async () => {
    const creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    for (const key of ["admin", "ops", "sales"]) {
      const c = creds.get(key)!;
      jars.set(key, await signInJar(c.email, c.password));
    }
    original = await mine();
  });
  after(async () => {
    if (original) {
      await owner`update public.tax_profiles set config = ${owner.json(original.config as never)} where id = ${original.id}`;
      await owner`update public.products set deleted_at = now() where tenant_id = ${TENANT_ONE} and sku like ${`TAX-${RUN}%`}`;
    }
    await owner.end();
    await getClient().end({ timeout: 1 });
  });

  it("only a tenant admin saves; operations can look; sales cannot even look", async () => {
    const beforeAll = JSON.stringify(await profiles());
    as("sales");
    await assert.rejects(getTaxRates(), SettingsForbiddenError);
    const stamp = original.updated_at.toISOString();
    for (const key of ["sales", "ops"]) {
      as(key);
      const r = await settings.updateTaxRatesAction({ expectedUpdatedAt: stamp, defaultRate: "1", codes: [] });
      assert.equal(!r.ok && r.error, "forbidden", key);
    }
    as("ops");
    assert.ok(await getTaxRates());
    assert.equal(JSON.stringify(await profiles()), beforeAll, "nothing written");
  });

  it("saves only the rates, writes one audit row, touches no other workspace, and refuses a stale tab", async () => {
    as("admin");
    const others = JSON.stringify((await profiles()).filter((p) => p.tenant_id !== TENANT_ONE));
    const count = await audits();
    const stale = (await getTaxRates())!.updatedAt;
    const r = await save("18", [{ code: CODE.toLowerCase(), rate: "5.00" }]);
    assert.equal(r.ok, true, JSON.stringify(r));
    const now = await mine();
    assert.deepEqual(
      now.config,
      { ...original.config, default_rate: "18", rates: { [CODE.toLowerCase()]: "5" }, rate_categories: {} },
      "GSTIN, state and the inclusive flag are kept"
    );
    assert.equal(await audits(), count + 1);
    assert.equal(JSON.stringify((await profiles()).filter((p) => p.tenant_id !== TENANT_ONE)), others);

    const late = await settings.updateTaxRatesAction({ expectedUpdatedAt: stale, defaultRate: "12", codes: [] });
    assert.equal(!late.ok && late.error, "stale");
    const bad = await save("101", []);
    assert.deepEqual(!bad.ok && Object.keys(bad.fieldErrors ?? {}), ["defaultRate"]);
    assert.equal(await audits(), count + 1);

    // The GSTR-1 table 8 kind of a 0% code is saved, survives a form that does not send it, and goes with the 0% rate.
    const kept = { code: CODE.toLowerCase(), rate: "5" };
    const zero = `${CODE}Z`;
    const kinds = async () => (await mine()).config.rate_categories;
    assert.equal((await save("18", [kept, { code: zero, rate: "0", category: "exempt" }])).ok, true);
    assert.deepEqual(await kinds(), { [zero.toUpperCase()]: "exempt" });
    assert.equal((await save("18", [kept, { code: zero, rate: "0" }])).ok, true);
    assert.deepEqual(await kinds(), { [zero.toUpperCase()]: "exempt" });
    assert.equal((await save("18", [kept, { code: zero, rate: "5", category: "exempt" }])).ok, false);
    assert.equal((await save("18", [kept])).ok, true);
    assert.deepEqual(await kinds(), {});
  });

  it("a code in use can change capitals but cannot be removed, however the product spells it", async () => {
    as("admin");
    const mixed = CODE.charAt(0).toLowerCase() + CODE.slice(1);
    const product = await catalog.createProductAction({ sku: `TAX-${RUN}-A`, name: "Tax item", sellingPrice: "100", taxCode: mixed });
    assert.equal(product.ok, true, JSON.stringify(product));
    const count = await audits();

    const removed = await save("18", []);
    assert.deepEqual(!removed.ok && [removed.error, removed.detail], ["tax_code_in_use", `${CODE.toLowerCase()}: 1`]);
    const swapped = await save("18", [{ code: `${CODE}X`, rate: "5" }]);
    assert.equal(!swapped.ok && swapped.error, "tax_code_in_use", "editing the code text is a removal");
    assert.equal(await audits(), count, "a refused save leaves no audit row");

    const renamed = await save("18", [{ code: CODE, rate: "5" }]);
    assert.equal(renamed.ok, true, JSON.stringify(renamed));
    const page = (await getTaxRates())!;
    assert.deepEqual(page.codes, [{ code: CODE, rate: "5", products: 1 }]);
    assert.equal(page.unknownCodes.some((u) => u.code.toLowerCase() === CODE.toLowerCase()), false);
  });

  it("a new order uses the saved rate; an earlier order keeps its own", async () => {
    as("admin");
    const [product] = await owner<{ id: string }[]>`
      select id from public.products where tenant_id = ${TENANT_ONE} and sku = ${`TAX-${RUN}-A`}`;
    const warehouse = (await listWarehouses())[0]!;
    const order = async () => {
      const r = await orders.createOrderAction({
        channel: "manual",
        warehouseId: warehouse.id,
        b2bAccountId: null,
        paymentType: "prepaid",
        taxProfileId: null,
        placeOfSupply: null,
        customer: { name: "Tax Test", phone: null, email: null, taxId: null },
        billingAddress: {},
        shippingAddress: {},
        slaDueAt: null,
        confirm: false,
        lines: [{ productId: product!.id, quantity: "1", description: null, hsnSac: null, taxCode: null }],
        idempotencyKey: `tax-${randomUUID()}`,
      } as Parameters<typeof orders.createOrderAction>[0]);
      assert.equal(r.ok, true, JSON.stringify(r));
      return r.ok ? r.data.orderId : "";
    };
    const rate = async (id: string) =>
      (await owner<{ r: string; t: string }[]>`
        select i.tax_rate::float8::text as r, o.tax_total::text as t
        from public.order_items i join public.orders o on o.id = i.order_id where i.order_id = ${id}`)[0]!;
    const first = await order();
    const before = await rate(first);
    assert.equal(before.r, "5", "the product spells the code differently and still gets its rate");
    const changed = await save("18", [{ code: CODE, rate: "12" }]);
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.equal((await rate(await order())).r, "12");
    assert.deepEqual(await rate(first), before);
  });
});
