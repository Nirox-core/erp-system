/**
 * Integration: Step 1 (who did it) with real Supabase sessions: names, addresses, costs and order money per role in History
 * and the action log, and the movement list of the product drawer. The former member is a real one: joined, acted,
 * removed.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import type { AuditAction } from "@/lib/audit/actions";

import { createAuthUser, RedirectSignal, requestState, signInJar, type CookieJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.91" }) },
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
const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });

const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const { loadProductMovementsAction } = await import("@/app/(dashboard)/inventory/read-actions");
const { AuditLogForbiddenError, listAuditLogs, listEntityHistory } = await import("@/lib/audit/query");
const { CatalogForbiddenError, getProductDetail, listLedgerEntries, listWarehouses } = await import("@/lib/catalog/queries");
const { logAction } = await import("@/lib/audit/log-action");
const { closeAnonymousPools, withTenant } = await import("@/lib/db");
const { getClient } = await import("@/lib/db/pool");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

type Result<T> = { ok: true; data: T } | { ok: false; error: string; detail?: string | null };
function ok<T>(r: Result<T>): T {
  assert.ok(r.ok, JSON.stringify(r));
  return r.data;
}
const key = (label: string) => `it-s1-${label}-${randomUUID()}`;

let creds: Map<string, { email: string; password: string }>;
const jars = new Map<string, CookieJar>();
async function as(user: string): Promise<void> {
  if (!jars.has(user)) jars.set(user, await signInJar(creds.get(user)!.email, creds.get(user)!.password));
  requestState.jar = jars.get(user)!;
}

let productId: string;
const orderId = randomUUID();
const leadId = randomUUID();
const formerEmail = `former-${RUN.toLowerCase()}@example.test`;

/** Written in the signed-in person's own session: Postgres refuses a row that names somebody else. */
const auditRow = (entityType: string, entityId: string, action: AuditAction, before: Record<string, unknown>, after: Record<string, unknown>) =>
  withTenant((tx) => logAction(tx, { action, entityType, entityId, summary: `step 1 ${RUN}`, before, after }));

describe("step 1: who did it", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    const wh = (await listWarehouses())[0]!.id;
    productId = ok(await catalog.createProductAction({ sku: `S1-${RUN}`, name: "Who did it", costPrice: "41.37", sellingPrice: "100" })).productId;
    const updatedAt = (await getProductDetail(productId))!.product.updatedAt;
    ok(await catalog.updateProductAction({ productId, expectedUpdatedAt: updatedAt, sku: `S1-${RUN}`, name: "Who did it now", costPrice: "62.19", sellingPrice: "120" }));

    const adjust = (movementType: "opening" | "receipt" | "adjustment", quantityDelta: string, reason: string) =>
      inventory.adjustStockAction({ warehouseId: wh, productId, bucket: "available", quantityDelta, movementType, reason, notes: null, idempotencyKey: key("adj") });
    ok(await adjust("opening", "50", "first stock"));
    await as("warehouse");
    ok(await adjust("adjustment", "-2", "broken"));
    await as("ops");
    ok(await adjust("adjustment", "5", "found"));

    const [sales] = await owner<{ id: string }[]>`select id from public.users where email = 'sales@founder.test'`;
    await owner`insert into public.crm_leads (id, tenant_id, title, assigned_user_id) values (${leadId}, ${TENANT_ONE}, ${`S1 ${RUN}`}, ${sales!.id})`;
    await as("admin");
    await auditRow("order", orderId, "order.tax_overridden", { tax_code: "GST18", grand_total: "118.0000", tax_total: "18.0000" }, { tax_code: "GST5", grand_total: "105.0000", tax_total: "5.0000" });
    await auditRow("crm_lead", leadId, "crm.lead_updated", { margin_pct: "9.5", cost_price: "41.3700", status: "new" }, { margin_pct: "8.5", cost_price: "62.1900", status: "qualified" });
    await owner`insert into public.audit_logs (tenant_id, actor_type, action, entity_type, entity_id, new_values) values (${TENANT_ONE}, 'system', 'order.created', 'order', ${orderId}, '{"status":"pending"}')`;

    // Someone who joined, packed an order, adjusted stock and left.
    await createAuthUser(formerEmail, "Former-Pass-2026!x");
    const [gone] = await owner<{ id: string }[]>`update public.users set full_name = 'Gone Person' where email = ${formerEmail} returning id`;
    await owner`insert into public.tenant_memberships (tenant_id, user_id, role) values (${TENANT_ONE}, ${gone!.id}, 'warehouse_staff')`;
    requestState.jar = await signInJar(formerEmail, "Former-Pass-2026!x");
    await auditRow("order", orderId, "order.status_changed", { status: "pending" }, { status: "packed" });
    ok(await adjust("receipt", "1", "left later"));
    await owner`delete from public.tenant_memberships where user_id = ${gone!.id}`;
  });

  after(async () => {
    await owner.end();
    await closeAnonymousPools();
    await getClient().end();
  });

  it("managers see the name, the address and old -> new, cost included", async () => {
    for (const role of ["admin", "ops"]) {
      await as(role);
      const row = (await listEntityHistory("product", productId)).find((r) => r.action === "catalog.product_updated")!;
      assert.deepEqual(row.actor, { kind: "member", name: "Founder Admin", email: "admin@founder.test" });
      assert.deepEqual([row.oldValues.cost_price, row.newValues.cost_price], ["41.3700", "62.1900"]);
      assert.deepEqual([row.oldValues.name, row.newValues.name], ["Who did it", "Who did it now"]);

      const logged = (await listAuditLogs({ entityId: productId, action: "stock.adjusted" })).map((r) => r.actor);
      assert.deepEqual(logged.shift(), { kind: "former", name: null, email: null });
      assert.deepEqual(logged, [
        { kind: "member", name: "Ops Manager", email: "ops@founder.test" },
        { kind: "member", name: "Warehouse Staff", email: "warehouse@founder.test" },
        { kind: "member", name: "Founder Admin", email: "admin@founder.test" },
      ]);
    }
  });

  it("System and Former member; a former member's name and address are not returned to anybody", async () => {
    for (const role of ["admin", "ops", "warehouse"]) {
      await as(role);
      const rows = await listEntityHistory("order", orderId);
      const kind = (action: string) => rows.find((r) => r.action === action)!.actor;
      assert.deepEqual(kind("order.created"), { kind: "system", name: null, email: null });
      assert.deepEqual(kind("order.status_changed"), { kind: "former", name: null, email: null });
      const everything = JSON.stringify(rows);
      assert.ok(!everything.includes(formerEmail) && !everything.includes("Gone Person"), role);
    }
    await as("admin");
    assert.equal((await listAuditLogs({ entityId: orderId, action: "order.status_changed" }))[0]!.actor.kind, "former");
  });

  it("warehouse staff get names without addresses, no cost and no order money", async () => {
    await as("warehouse");
    const product = await listEntityHistory("product", productId);
    const row = product.find((r) => r.action === "catalog.product_updated")!;
    assert.deepEqual(row.actor, { kind: "member", name: "Founder Admin", email: null });
    assert.deepEqual([row.oldValues.selling_price, row.newValues.selling_price], ["100.0000", "120.0000"]);
    const order = await listEntityHistory("order", orderId);
    const tax = order.find((r) => r.action === "order.tax_overridden")!;
    assert.deepEqual([tax.oldValues, tax.newValues], [{ tax_code: "GST18" }, { tax_code: "GST5" }]);
    assert.doesNotMatch(JSON.stringify([product, order]), /@|cost_price|margin|41\.37|62\.19|118\.0|105\.0/);
    await assert.rejects(listAuditLogs({}), AuditLogForbiddenError);

    await as("ops");
    const seen = (await listEntityHistory("order", orderId)).find((r) => r.action === "order.tax_overridden")!;
    assert.equal(seen.newValues.grand_total, "105.0000");
  });

  it("sales reps get names without addresses, cost or margin; viewers get no history", async () => {
    await as("sales");
    const lead = await listEntityHistory("crm_lead", leadId);
    assert.deepEqual(lead[0]!.actor, { kind: "member", name: "Founder Admin", email: null });
    assert.deepEqual([lead[0]!.oldValues, lead[0]!.newValues], [{ status: "new" }, { status: "qualified" }]);
    assert.doesNotMatch(JSON.stringify(lead), /@|cost_price|margin/);
    await assert.rejects(listEntityHistory("product", productId), AuditLogForbiddenError);
    await assert.rejects(listAuditLogs({}), AuditLogForbiddenError);

    await as("viewer");
    for (const [type, id] of [["product", productId], ["crm_lead", leadId], ["order", orderId]] as const) {
      await assert.rejects(listEntityHistory(type, id), AuditLogForbiddenError);
    }
  });

  it("the ledger filters by movement type and pages without gaps", async () => {
    await as("ops");
    const types = async (movementType?: string) => (await listLedgerEntries({ productId, movementType })).map((r) => r.movementType);
    assert.deepEqual(await types(), ["receipt", "adjustment", "adjustment", "opening"]);
    assert.deepEqual(await types("adjustment"), ["adjustment", "adjustment"]);
    assert.deepEqual(await types("opening"), ["opening"]);
    assert.deepEqual(await types("sale"), []);
    await assert.rejects(listLedgerEntries({ productId, movementType: "nope" }));

    const first = await listLedgerEntries({ productId, movementType: "adjustment", limit: 1 });
    const second = await listLedgerEntries({ productId, movementType: "adjustment", limit: 1, beforeSeq: first[0]!.seq });
    assert.deepEqual([first[0]!.reason, second[0]!.reason], ["found", "broken"]);
  });

  it("the drawer's list: adjustments first, all on request, no ids, addresses or costs", async () => {
    await as("warehouse");
    const page = ok(await loadProductMovementsAction({ productId }));
    assert.equal(page.hasMore, false);
    assert.deepEqual(
      page.rows.map((r) => [r.actor.name, r.quantityDelta, r.balanceAfter, r.reason]),
      [["Ops Manager", "5.0000", "53.0000", "found"], ["Warehouse Staff", "-2.0000", "48.0000", "broken"]]
    );
    assert.deepEqual(Object.keys(page.rows[0]!).sort(), ["actor", "balanceAfter", "bucket", "createdAt", "movementType", "quantityDelta", "reason", "seq", "warehouseCode"]);
    assert.doesNotMatch(JSON.stringify(page), /@|cost/i);
    const all = ok(await loadProductMovementsAction({ productId, allMovements: true })).rows;
    assert.deepEqual(all.map((r) => r.actor.kind), ["former", "member", "member", "member"]);
    assert.ok(!JSON.stringify(all).includes("Gone"));
    const older = ok(await loadProductMovementsAction({ productId, beforeSeq: page.rows[0]!.seq }));
    assert.deepEqual(older.rows.map((r) => r.reason), ["broken"]);
    assert.equal((await loadProductMovementsAction({ productId: "x" })).ok, false);
  });

  it("every movement type the database allows has a name in the list", async () => {
    const [c] = await owner<{ def: string }[]>`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'stock_ledger_movement_type_check'`;
    const { LEDGER_MOVEMENT_TYPES } = await import("@/lib/catalog/schemas");
    assert.deepEqual([...c!.def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort(), [...LEDGER_MOVEMENT_TYPES].sort());
  });

  it("a product of another workspace gives an empty list", async () => {
    await as("admin");
    assert.deepEqual(ok(await loadProductMovementsAction({ productId: randomUUID(), allMovements: true })), { rows: [], hasMore: false });
    const [other] = await owner<{ product_id: string }[]>`select product_id from public.stock_ledger where tenant_id <> ${TENANT_ONE} limit 1`;
    if (other) assert.deepEqual(ok(await loadProductMovementsAction({ productId: other.product_id, allMovements: true })).rows, []);
  });

  it("sales reps and viewers are refused", async () => {
    for (const role of ["sales", "viewer"]) {
      await as(role);
      await assert.rejects(listLedgerEntries({ productId, movementType: "adjustment" }), CatalogForbiddenError);
      const res = await loadProductMovementsAction({ productId });
      assert.equal(res.ok, false);
      assert.equal(res.ok ? null : res.error, "forbidden");
    }
  });
});
