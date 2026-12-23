/**
 * Integration: pre-launch hardening, sprint A. What pgTAP cannot show in one session: two transactions waiting for
 * each other, the worker's batch loop, the workspace header and the /admin mode switch through the real actions.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { sql } from "drizzle-orm";
import postgres from "postgres";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

let extraHeaders: Record<string, string> = {};
mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.27", ...extraHeaders }) },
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

type SyncDb = typeof import("@/lib/db/sync-worker");
const realSync: SyncDb = await import("@/lib/db/sync-worker");
/** Set by the worker test only; every other test runs the real queue functions. */
let fakeQueue: Pick<SyncDb, "claimSyncJobs" | "finishSyncJob"> | null = null;
mock.module("@/lib/db/sync-worker", {
  namedExports: {
    ...realSync,
    claimSyncJobs: ((...a) => (fakeQueue ?? realSync).claimSyncJobs(...a)) as SyncDb["claimSyncJobs"],
    finishSyncJob: ((...a) => (fakeQueue ?? realSync).finishSyncJob(...a)) as SyncDb["finishSyncJob"],
  },
});

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";
const { withVerifiedTenant, getClient } = await import("@/lib/db/pool");
const { getServerSessionContext } = await import("@/lib/auth/server");
const { runSyncWorker } = await import("@/lib/sync/worker");
const { EXPECTED_TENANT_HEADER } = await import("@/lib/auth/expected-tenant");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const platformActions = await import("@/app/admin/actions");
const shell = await import("@/app/(dashboard)/actions");
const syncRoute = await import("@/app/api/sync/worker/route");
const orders = await import("@/app/(dashboard)/orders/actions");
const catalogQueries = await import("@/lib/catalog/queries");
const marketplace = await import("@/lib/marketplace/queries");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

/** Plays the other session (owner connection, local stack only). */
const other = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 3, prepare: false, onnotice: () => {} });
let creds: Map<string, { email: string; password: string }>;
const jars = new Map<string, typeof requestState.jar>();
const RUN = Date.now().toString(36).toUpperCase();

async function as(key: string): Promise<void> {
  let jar = jars.get(key);
  if (!jar) {
    const c = creds.get(key);
    assert.ok(c, `dev user ${key}`);
    jar = await signInJar(c.email, c.password);
    jars.set(key, jar);
  }
  requestState.jar = jar;
}
function ok<T>(res: { ok: true; data: T } | { ok: false; error: string }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return (res as { ok: true; data: T }).data;
}
function denied(res: { ok: boolean; error?: string; detail?: string | null }, error: string, detail?: string): void {
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error, error, JSON.stringify(res));
  if (detail) assert.equal(res.detail, detail);
}
async function inTenant<T>(fn: Parameters<typeof withVerifiedTenant<T>>[2]): Promise<T> {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, TENANT_ONE, fn);
}
const newProduct = (sku: string) =>
  catalog.createProductAction({ sku, name: `Hardening ${sku}`, brand: "Acme", hsnSac: "6109", sellingPrice: "399", mrp: "499", costPrice: "10" });
/** Resolves to "waiting" when the promise is still blocked after `ms`. */
const stillWaiting = (p: Promise<unknown>, ms = 500) => Promise.race([p.then(() => "finished", () => "failed"), sleep(ms).then(() => "waiting")]);
function csvForm(text: string, idempotencyKey: string): FormData {
  const form = new FormData();
  form.set("file", new File([text], "import.csv", { type: "text/csv" }));
  form.set("idempotencyKey", idempotencyKey);
  return form;
}

let wh: { id: string; code: string };

describe("pre-launch hardening A (real sessions, real DB)", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    const found = (await catalogQueries.listWarehouses())[0]!;
    wh = { id: found.id, code: found.code };
  });
  after(async () => {
    await other.end({ timeout: 5 });
    await getClient().end({ timeout: 5 });
  });

  it("a page rendered for another workspace cannot write; the switcher still works", async () => {
    await as("admin");
    const sku = `PLA-${RUN}-TAB`;
    try {
      for (const stale of [randomUUID(), "", "not-a-tenant"]) {
        extraHeaders = { [EXPECTED_TENANT_HEADER]: stale };
        denied(await newProduct(sku), "workspace_changed");
      }
      assert.equal((await shell.switchWorkspaceAction({ tenantId: TENANT_ONE })).ok, true, "leaving the stale workspace is allowed");
      assert.equal((await catalogQueries.listProducts({ q: sku })).rows.length, 0, "nothing was saved");
      extraHeaders = { [EXPECTED_TENANT_HEADER]: TENANT_ONE };
      ok(await newProduct(sku));
    } finally {
      extraHeaders = {};
    }
  });

  it("only a super admin switches a workspace between Sandbox and Live, once per change and audited", async () => {
    const mode = async () => (await other<{ sandbox_mode: boolean }[]>`select sandbox_mode from public.tenants where id = ${TENANT_ONE}`)[0]!.sandbox_mode;
    const rows = async () =>
      other<{ old_values: { sandbox_mode: boolean }; new_values: { sandbox_mode: boolean }; reason: string }[]>`
        select old_values, new_values, metadata->>'reason' as reason from public.audit_logs
        where action = 'admin.sandbox_mode_set' and tenant_id = ${TENANT_ONE} order by created_at desc`;
    const original = await mode();
    await as("ops");
    denied(await platformActions.adminSetSandboxModeAction(TENANT_ONE, !original, "integration test"), "forbidden");
    await as("admin");
    denied(await platformActions.adminSetSandboxModeAction(TENANT_ONE, !original, "x"), "invalid_input");
    denied(await platformActions.adminSetSandboxModeAction(randomUUID(), !original, "integration test"), "not_found");
    const logged = (await rows()).length;
    try {
      const res = ok(await platformActions.adminSetSandboxModeAction(TENANT_ONE, !original, "integration test"));
      assert.equal(res.sandboxMode, !original);
      assert.equal(await mode(), !original);
      denied(await platformActions.adminSetSandboxModeAction(TENANT_ONE, !original, "integration test"), "platform_target", "unchanged");
      const after = await rows();
      assert.equal(after.length, logged + 1, "one audit row per change");
      assert.deepEqual([after[0]!.old_values.sandbox_mode, after[0]!.new_values.sandbox_mode, after[0]!.reason], [original, !original, "integration test"]);
    } finally {
      if ((await mode()) !== original) ok(await platformActions.adminSetSandboxModeAction(TENANT_ONE, original, "integration test: restore"));
    }
  });

  it("an admin's currency edit waits for a document being created, then is refused", async () => {
    const tenant = randomUUID();
    await other`insert into public.tenants (id, slug, name, country_code, base_currency) values (${tenant}, ${`pla-${RUN.toLowerCase()}`}, 'Currency race', 'IN', 'INR')`;
    let edit: Promise<unknown> = Promise.resolve();
    await other.begin(async (tx) => {
      await tx`insert into public.orders (tenant_id, channel, currency, external_order_id, subtotal, grand_total) values (${tenant}, 'shopify', 'INR', 'RACE-1', 0, 0)`;
      edit = other`update public.tenants set base_currency = 'USD' where id = ${tenant}`.then((r) => r);
      edit.catch(() => {});
      assert.equal(await stillWaiting(edit), "waiting", "the edit waits for the open document");
    });
    await assert.rejects(edit, (e: { code?: string }) => e.code === "22023", "the first document locks the currency");
    const [t] = await other<{ base_currency: string }[]>`select btrim(base_currency) as base_currency from public.tenants where id = ${tenant}`;
    assert.equal(t!.base_currency, "INR");
  });

  it("a SKU deleted during an import is seen as deleted, and an import holds its SKUs until it commits", async () => {
    await as("ops");
    const sku = `PLA-${RUN}-IMP`;
    const productId = ok(await newProduct(sku)).productId;
    const file = `sku,warehouse_code,stock_qty,reason\r\n${sku},${wh.code},3,Race`;

    let importing: ReturnType<typeof catalog.commitCatalogImportAction> | null = null;
    await other.begin(async (tx) => {
      await tx`update public.products set deleted_at = now() where id = ${productId}`;
      importing = catalog.commitCatalogImportAction(csvForm(file, `csv:pla-a-${randomUUID()}`));
      assert.equal(await stillWaiting(importing), "waiting", "the import waits for the delete");
    });
    const result = ok(await importing!);
    assert.equal(result.status, "rejected", "the row is classified against the deleted SKU");
    const [stock] = await other<{ n: number }[]>`select count(*)::int as n from public.stock_ledger where product_id = ${productId}`;
    assert.equal(stock!.n, 0, "no stock lands on a deleted product");

    const live = ok(await newProduct(`${sku}2`)).productId;
    let remove: Promise<unknown> = Promise.resolve();
    await inTenant(async (tx) => {
      const rows = await tx.execute<{ result: { status: string } }>(sql`
        select app.rpc_catalog_import(${JSON.stringify([{ row: 1, sku: `${sku}2`, warehouse_code: wh.code, stock_qty: "2", reason: "Race" }])}::jsonb, true, ${`csv:pla-b-${randomUUID()}`}) as result`);
      assert.equal(rows[0]?.result.status, "committed", JSON.stringify(rows[0]));
      remove = other`update public.products set deleted_at = now() where id = ${live}`.then((r) => r);
      remove.catch(() => {});
      assert.equal(await stillWaiting(remove), "waiting", "the delete waits for the import");
    });
    // Afterwards the usual rule decides (a product with stock may be refused); it just may not slip in between.
    await remove.catch((e: { code?: string }) => assert.equal(e.code, "OM020"));
  });

  it("deleting a SKU mapping waits for a finishing sync job instead of deadlocking with it", async () => {
    await as("admin");
    const existing = (await marketplace.listChannelConnections()).find((c) => c.mode === "sandbox" && c.connectorId === "woocommerce");
    const connectionId =
      existing?.id ??
      ok(await integrations.createChannelConnectionAction({ connectorId: "woocommerce", region: "GLOBAL", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh.id] })).connectionId;
    const sku = `PLA-${RUN}-MAP`;
    const productId = ok(await newProduct(sku)).productId;
    const listingId = ok(
      await integrations.saveListingDraftAction({ connectionId, productId, externalSku: sku, title: "Mapping", sellingPrice: "399", mrp: "499", currency: "INR", attributes: {} })
    ).listingId;
    const [row] = await other<{ sku_mapping_id: string }[]>`select sku_mapping_id from public.channel_listings where id = ${listingId}`;
    const mappingId = row!.sku_mapping_id;

    // An edit is refused while a job is sending the listing.
    const listing = (await marketplace.getChannelListing(listingId))!;
    const [job] = await other<{ id: string }[]>`
      insert into public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, idempotency_key, run_after)
      values (${TENANT_ONE}, ${connectionId}, ${listingId}, 'listing_update', ${`pla-${randomUUID()}`}, now() + interval '1 day') returning id`;
    const edit = {
      listingId, title: "Edited", sellingPrice: "389", mrp: "499", currency: "INR", attributes: {}, expectedUpdatedAt: listing.updatedAt,
    } as unknown as Parameters<typeof integrations.updateListingAction>[0];
    const busy = await integrations.updateListingAction(edit);
    denied(busy, "listing_conflict", "listing_busy");
    await other`update public.sync_jobs set status = 'cancelled' where id = ${job!.id}`;

    const remove = () => integrations.deleteSkuMappingAction({ mappingId } as Parameters<typeof integrations.deleteSkuMappingAction>[0]);

    // The cascade would take a running job with it: refused, without waiting for the job.
    const lease = randomUUID();
    await other`update public.sync_jobs set status = 'running', lease_token = ${lease}, leased_until = now() + interval '5 minutes', completed_at = null, attempts = 1 where id = ${job!.id}`;
    denied(await remove(), "listing_conflict", "listing_busy");

    // A real finish holds connection, listing and job; the delete queues behind it instead of deadlocking.
    let queued: ReturnType<typeof remove> | null = null;
    await other.begin(async (tx) => {
      await tx`set local lock_timeout = '3s'`;
      await tx`select id from public.channel_listings where id = ${listingId} for no key update`;
      queued = remove();
      assert.equal(await stillWaiting(queued), "waiting");
      await tx`select app.sync_job_finish(${job!.id}, ${lease}, ${tx.json({ ok: false, retryable: false, error_code: "adapter_error" })})`;
    });
    assert.equal((await queued!).ok, true, JSON.stringify(await queued!));
  });

  it("a mapping delete that has to wait for the listing lets the other side reach the mapping", async () => {
    await as("admin");
    const connectionId = (await marketplace.listChannelConnections()).find((c) => c.mode === "sandbox" && c.connectorId === "woocommerce")!.id;
    const sku = `PLA-${RUN}-MAP2`;
    const productId = ok(await newProduct(sku)).productId;
    const listingId = ok(
      await integrations.saveListingDraftAction({ connectionId, productId, externalSku: sku, title: "Mapping", sellingPrice: "399", mrp: "499", currency: "INR", attributes: {} })
    ).listingId;
    const [row] = await other<{ sku_mapping_id: string }[]>`select sku_mapping_id from public.channel_listings where id = ${listingId}`;
    const mappingId = row!.sku_mapping_id;
    let deleting: ReturnType<typeof integrations.deleteSkuMappingAction> | null = null;
    await other.begin(async (tx) => {
      await tx`select id from public.channel_listings where id = ${listingId} for update`;
      deleting = integrations.deleteSkuMappingAction({ mappingId } as Parameters<typeof integrations.deleteSkuMappingAction>[0]);
      assert.equal(await stillWaiting(deleting), "waiting");
      await tx`set local lock_timeout = '2s'`;
      await tx`select id from public.sku_mappings where id = ${mappingId} for update`;
    });
    assert.equal((await deleting!).ok, true);
  });

  it("shipping an order does not deadlock with a finishing order job, but still waits for a disconnect", async () => {
    await as("admin");
    const conns = await marketplace.listChannelConnections();
    const feed =
      conns.find((c) => c.connectorId === "flipkart" && c.mode === "sandbox")?.id ??
      ok(await integrations.createChannelConnectionAction({ connectorId: "flipkart", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh.id] })).connectionId;
    ok(await orders.fetchChannelOrdersAction({ connectionId: feed, jobType: "order_fetch", idempotencyKey: `pla-${randomUUID()}` }));
    ok(await integrations.runSandboxSyncAction());
    ok(await integrations.runSandboxSyncAction());
    const [order] = await other<{ id: string }[]>`
      select id from public.orders where tenant_id = ${TENANT_ONE} and channel_connection_id = ${feed} and source = 'marketplace' limit 1`;
    assert.ok(order, "sandbox orders were ingested");
    const enqueue = (tx: postgres.Sql | postgres.TransactionSql) =>
      tx`select app.sync_enqueue_order_job(${TENANT_ONE}, ${feed}, ${order.id}, 'credit_note_fetch', ${`pla-${randomUUID()}`})`;

    // Worker: connection, then the order. User: the order, then the connection through the enqueue.
    let shipping: Promise<unknown> = Promise.resolve();
    let userHoldsOrder = () => {};
    const held = new Promise<void>((resolve) => (userHoldsOrder = resolve));
    await other.begin(async (worker) => {
      await worker`set local lock_timeout = '5s'`;
      await worker`select id from public.channel_connections where id = ${feed} for no key update`;
      shipping = other.begin(async (user) => {
        await user`set local lock_timeout = '5s'`;
        await user`select id from public.orders where id = ${order.id} for update`;
        userHoldsOrder();
        await sleep(300);
        await enqueue(user);
      });
      shipping.catch(() => {});
      await held;
      await worker`select id from public.orders where id = ${order.id} for update`;
    });
    await shipping;

    let late: Promise<unknown> = Promise.resolve();
    await other.begin(async (tx) => {
      await tx`select id from public.channel_connections where id = ${feed} for update`;
      late = enqueue(other).then((r) => r);
      assert.equal(await stillWaiting(late), "waiting", "a disconnect still holds back new jobs");
    });
    await late;
  });

  it("the sync worker route answers the same 401 without a secret, with a wrong one and when none is configured", async () => {
    const original = process.env.SYNC_WORKER_SECRET;
    const call = async (auth: string | null, body = "{}") => {
      const res = await syncRoute.POST(new Request("http://localhost/api/sync/worker", { method: "POST", body, headers: auth ? { authorization: auth } : {} }));
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    const quiet = mock.method(console, "error", () => {});
    try {
      process.env.SYNC_WORKER_SECRET = "w".repeat(40);
      assert.deepEqual(await call(null), [401, "unauthorized"]);
      assert.deepEqual(await call(`Bearer ${"x".repeat(40)}`), [401, "unauthorized"]);
      assert.equal((await call(`Bearer ${"w".repeat(40)}`, '{"limit":"many"}'))[0], 400);
      delete process.env.SYNC_WORKER_SECRET;
      quiet.mock.resetCalls();
      assert.deepEqual(await call(`Bearer ${"w".repeat(40)}`), [401, "unauthorized"]);
      assert.equal(quiet.mock.callCount(), 1, "the missing secret is logged on the server");
    } finally {
      quiet.mock.restore();
      if (original === undefined) delete process.env.SYNC_WORKER_SECRET;
      else process.env.SYNC_WORKER_SECRET = original;
    }
  });

  it("the worker claims at most five jobs per lease, keeps going, and survives a result it cannot store", async () => {
    const queue = Array.from({ length: 12 }, (_, i) => ({ job_id: randomUUID(), lease_token: randomUUID(), n: i }));
    const ids = queue.map((j) => j.job_id);
    const claims: number[] = [];
    const finished: string[] = [];
    fakeQueue = {
      claimSyncJobs: (async (o: { limit: number }) => {
        claims.push(o.limit);
        return queue.splice(0, o.limit).map((j) => ({
          job_id: j.job_id, lease_token: j.lease_token, tenant_id: TENANT_ONE, channel: "shopify", region: "IN", job_type: "connection_test",
        }));
      }) as unknown as SyncDb["claimSyncJobs"],
      finishSyncJob: (async (id: string) => {
        if (id === ids[1]) throw Object.assign(new Error("numeric field overflow"), { code: "22003" });
        if (id === ids[2]) throw Object.assign(new Error("lease lost"), { code: "OM034" });
        finished.push(id);
        return "succeeded";
      }) as unknown as SyncDb["finishSyncJob"],
    };
    const quiet = [mock.method(console, "error", () => {}), mock.method(console, "warn", () => {})];
    try {
      const summary = await runSyncWorker({ tenantId: randomUUID(), sandboxOnly: true, limit: 11 });
      assert.deepEqual(claims, [5, 5, 1]);
      assert.equal(summary.claimed, 11);
      assert.equal(summary.succeeded, 9);
      assert.equal(summary.failed, 1);
      assert.equal(summary.leaseLost, 1);
      assert.deepEqual(finished, ids.slice(0, 11).filter((_, i) => i !== 1 && i !== 2));
      assert.ok(quiet[0]!.mock.calls.some((c) => String(c.arguments[0]).includes(ids[1]!)), "the failed store is logged with its job id");
    } finally {
      fakeQueue = null;
      quiet.forEach((m) => m.mock.restore());
    }
  });
});
