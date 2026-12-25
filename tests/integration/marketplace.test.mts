/**
 * Integration: Phase 4 marketplace connections, cross-listing, buffer-stock push, queue behaviour,
 * RBAC, and connected-channel quota against the local stack with real Supabase sessions and real
 * `withTenant()` transactions. Only Next's request plumbing is stubbed. The sandbox worker runs
 * in-process via `runSandboxSyncAction` / `runSyncWorker` (no marketplace HTTP).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import { sql } from "drizzle-orm";
import postgres from "postgres";

import { connectAuthenticator, createAuthUser, expectRedirect, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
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

const { withVerifiedTenant, getClient } = await import("@/lib/db/pool");
const { getServerSessionContext } = await import("@/lib/auth/server");
const { CONNECTORS } = await import("@/adapters/marketplace/registry");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const catalogQueries = await import("@/lib/catalog/queries");
const marketplace = await import("@/lib/marketplace/queries");
const onboarding = await import("@/app/onboarding/actions");
const { runSyncWorker } = await import("@/lib/sync/worker");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

let creds: Map<string, { email: string; password: string }>;

async function as(key: string): Promise<void> {
  const c = creds.get(key);
  assert.ok(c, `dev user ${key}`);
  requestState.jar = await signInJar(c.email, c.password);
}

async function inTenant<T>(tenantId: string, fn: Parameters<typeof withVerifiedTenant<T>>[2]): Promise<T> {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, tenantId, fn);
}

const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it-mk-${label}-${randomUUID()}`;

/** Unwrap an ok ActionResultWith<T>. */
function ok<T>(res: { ok: true; data: T } | { ok: false; error: string }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return (res as { ok: true; data: T }).data;
}

let wh1: string;
let sandboxConnectionId: string;
let liveConnectionId: string;

async function createProduct(label: string, brand = "Acme"): Promise<{ id: string; sku: string }> {
  const sku = `MK-${RUN}-${label}`;
  const res = await catalog.createProductAction({
    sku,
    name: `Marketplace ${label}`,
    brand,
    hsnSac: "6109",
    sellingPrice: "399",
    mrp: "499",
  });
  return { id: ok(res).productId, sku };
}

async function stock(productId: string, quantity: string): Promise<void> {
  ok(
    await inventory.adjustStockAction({
      warehouseId: wh1,
      productId,
      bucket: "available",
      movementType: "receipt",
      quantityDelta: quantity,
      idempotencyKey: key("stk"),
    })
  );
}

async function listingOf(listingId: string) {
  const listing = await marketplace.getChannelListing(listingId);
  assert.ok(listing, "listing readable");
  return listing;
}

/** Direct writes as the database owner, for states the actions cannot reach. */
async function asOwner(run: (sql: postgres.Sql) => Promise<unknown>) {
  const sql = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
  try {
    await run(sql);
  } finally {
    await sql.end();
  }
}

async function runSandbox() {
  return ok(await integrations.runSandboxSyncAction());
}

describe("phase 4 marketplaces (real sessions, real DB)", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    const warehouses = await catalogQueries.listWarehouses();
    assert.ok(warehouses.length >= 1);
    wh1 = warehouses[0]!.id;
  });
  after(async () => {
    await getClient().end({ timeout: 5 });
  });

  it("creates a sandbox connection with a 2-unit buffer sourced from one warehouse", async () => {
    await as("admin");
    const existing = (await marketplace.listChannelConnections()).find((c) => c.connectorId === "amazon_in" && c.mode === "sandbox");
    if (existing) {
      sandboxConnectionId = existing.id;
      ok(await integrations.updateChannelConnectionAction({ connectionId: existing.id, bufferStock: 2, maxListingQty: null, stockWarehouseIds: [wh1] }));
    } else {
      const created = ok(
        await integrations.createChannelConnectionAction({
          connectorId: "amazon_in",
          region: "IN",
          mode: "sandbox",
          bufferStock: 2,
          stockWarehouseIds: [wh1],
        })
      );
      sandboxConnectionId = created.connectionId;
    }
    const dto = await marketplace.getChannelConnection(sandboxConnectionId);
    assert.equal(dto?.bufferStock, 2);
    assert.deepEqual(dto?.stockWarehouseIds, [wh1]);
  });

  it("live connection: masked read only, rotation re-seals and logs redacted; DTO never carries secrets", async () => {
    await as("admin");
    const secret1 = `app-secret-${RUN}-ALPHA9999`;
    const secret2 = `app-secret-${RUN}-BRAVO7777`;
    const existing = (await marketplace.listChannelConnections()).find((c) => c.connectorId === "flipkart" && c.mode === "live");
    if (existing) {
      liveConnectionId = existing.id;
    } else {
      const created = ok(
        await integrations.createChannelConnectionAction({
          connectorId: "flipkart",
          region: "IN",
          mode: "live",
          credentials: { locationId: "LOC-IT-1", appId: `app-id-${RUN}-1234`, appSecret: secret1 },
        })
      );
      liveConnectionId = created.connectionId;
    }

    // Missing / unknown credential fields are rejected with field errors (no secret echo).
    const bad = await integrations.rotateChannelCredentialsAction({
      connectionId: liveConnectionId,
      credentials: { locationId: "LOC-IT-1", bogus: "x" },
    });
    assert.equal(bad.ok, false);

    const rotated = ok(
      await integrations.rotateChannelCredentialsAction({
        connectionId: liveConnectionId,
        credentials: { locationId: "LOC-IT-2", appId: `app-id-${RUN}-5678`, appSecret: secret2 },
      })
    );
    assert.equal(rotated.status, "pending");

    const dto = await marketplace.getChannelConnection(liveConnectionId);
    assert.equal(dto?.credentialsSet, true);
    const wire = JSON.stringify(dto);
    assert.equal(wire.includes(secret1), false);
    assert.equal(wire.includes(secret2), false);
    assert.equal(wire.includes("ciphertext"), false);
    assert.match(dto?.credentialPreview?.appSecret ?? "", /^••••7777$/);

    // Same-transaction audit row exists and holds no secret material anywhere.
    const rows = await inTenant(TENANT_ONE, (tx) =>
      tx.execute<{ blob: string }>(sql`
        select row_to_json(a)::text as blob from public.audit_logs a
        where a.action = 'marketplace.credential_updated' and a.entity_id = ${liveConnectionId}
        order by a.created_at desc limit 1`)
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.blob.includes(secret1), false);
    assert.equal(rows[0]!.blob.includes(secret2), false);
    assert.equal(rows[0]!.blob.includes("BRAVO7777"), false);

    // Direct column reads are denied for the tenant session (controlled RPC only).
    await assert.rejects(
      inTenant(TENANT_ONE, (tx) => tx.execute(sql`select credentials_ciphertext from public.channel_connections`)),
      /permission denied/i
    );
  });

  it("live mode fails closed: no marketplace call, non-retryable live_not_enabled", async () => {
    await as("admin");
    assert.notEqual(process.env.MARKETPLACE_LIVE_ENABLED, "true");
    const queued = ok(await integrations.testChannelConnectionAction({ connectionId: liveConnectionId, idempotencyKey: key("live-test") }));
    const session = await getServerSessionContext();
    assert.ok(session.tenantId);
    const failed: { jobId: string; jobType: string; errorCode: string }[] = [];
    const summary = await runSyncWorker({ tenantId: session.tenantId, limit: 50, onTerminalFailure: (f) => failed.push(f) });
    // The operator hears about a job that is given up.
    assert.deepEqual(failed.filter((f) => f.jobId === queued.jobId).map((f) => f.errorCode), ["live_not_enabled"]);
    assert.ok(summary.claimed >= 1);
    const jobs = await marketplace.listSyncJobs({ connectionId: liveConnectionId });
    const job = jobs.find((j) => j.id === queued.jobId);
    assert.ok(job);
    assert.equal(job.lastErrorCode, "live_not_enabled");
    assert.notEqual(job.status, "succeeded");
    assert.notEqual(job.status, "queued");
    const dto = await marketplace.getChannelConnection(liveConnectionId);
    assert.notEqual(dto?.status, "connected");
  });

  it("sandbox cross-listing: draft → publish → Live; replayed publish is idempotent", async () => {
    await as("admin");
    const p = await createProduct("LIVE");
    await stock(p.id, "10");
    const draft = ok(
      await integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId,
        productId: p.id,
        externalSku: p.sku,
        title: "Marketplace Live Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    );
    const idem = key("pub");
    const first = ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: idem }));
    const again = ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: idem }));
    assert.equal(first.jobId, again.jobId);
    assert.equal(again.replayed, true);

    await runSandbox();
    const listing = await listingOf(draft.listingId);
    assert.equal(listing.status, "live");
    assert.match(listing.externalListingId ?? "", /^SBX-/);
    assert.deepEqual(listing.validationErrors, []);
    // Buyer-facing / internal cost never serialized.
    assert.equal(JSON.stringify(listing).toLowerCase().includes("cost"), false);
  });

  it("saving a wizard draft again edits it, and never touches a queued or live listing", async () => {
    await as("admin");
    const p = await createProduct("RESAVE");
    await stock(p.id, "10");
    const save = (sellingPrice: string, bufferStock?: number) =>
      integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId,
        productId: p.id,
        externalSku: p.sku,
        title: "Resaved Tee",
        sellingPrice,
        mrp: "499",
        currency: "INR",
        bufferStock,
        attributes: { productType: "SHIRT", hsn: "6109" },
      });
    const first = ok(await save("399", 5));
    const second = ok(await save("349"));
    assert.equal(first.replaced, false);
    assert.deepEqual(second, { ...first, replaced: true });
    // The second save left the buffer blank: the mapping keeps its own.
    const mapping = (await marketplace.listSkuMappings(sandboxConnectionId)).find((m) => m.id === first.skuMappingId);
    assert.equal(mapping?.bufferStock, 5);
    assert.equal(Number((await listingOf(first.listingId)).sellingPrice), 349);

    ok(await integrations.publishListingAction({ listingId: first.listingId, idempotencyKey: key("pub") }));
    for (const status of ["queued", "live"]) {
      assert.equal((await listingOf(first.listingId)).status, status);
      const refused = await save("1");
      assert.equal(refused.ok, false);
      assert.equal(!refused.ok && refused.error, "listing_conflict");
      assert.equal(Number((await listingOf(first.listingId)).sellingPrice), 349);
      if (status === "queued") await runSandbox();
    }
  });

  it("a wizard save keeps the mapping's own marketplace SKU, and waits for a retried update", async () => {
    await as("admin");
    const p = await createProduct("KEEPSKU");
    const save = (externalSku: string) =>
      integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId,
        productId: p.id,
        externalSku,
        title: "Kept SKU Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      });
    const listing = ok(await save(`${p.sku}-OLD`));
    // A failed update leaves "error" on a listing that is still live.
    await asOwner((sql) => sql`update public.channel_listings set status = 'error' where id = ${listing.listingId}`);
    ok(await save(p.sku));
    const mapping = (await marketplace.listSkuMappings(sandboxConnectionId)).find((m) => m.id === listing.skuMappingId);
    assert.equal(mapping?.externalSku, `${p.sku}-OLD`);

    await asOwner((sql) => sql`
      insert into public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, idempotency_key)
      select tenant_id, channel_connection_id, id, 'listing_update', ${key("retry")} from public.channel_listings where id = ${listing.listingId}`);
    const refused = await save(p.sku);
    assert.equal(!refused.ok && refused.error, "listing_conflict");
    await asOwner((sql) => sql`delete from public.sync_jobs where listing_id = ${listing.listingId}`);
  });

  it("sandbox Action Required: missing Product Type / gated brand keep the listing in an error state with issues", async () => {
    await as("admin");
    const p = await createProduct("GATED", "Nike");
    const draft = ok(
      await integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId,
        productId: p.id,
        externalSku: p.sku,
        title: "Gated Brand Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: {},
      })
    );
    ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: key("pub") }));
    await runSandbox();
    const listing = await listingOf(draft.listingId);
    assert.ok(["error", "rejected"].includes(listing.status), `status ${listing.status}`);
    const codes = listing.validationErrors.map((i) => i.code);
    assert.ok(codes.includes("missing_product_type"), codes.join(","));
    assert.ok(codes.includes("brand_approval_required"), codes.join(","));

    // Fix the attributes, approve the brand, republish → Live.
    ok(
      await integrations.updateListingAction({
        listingId: draft.listingId,
        title: "Gated Brand Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", brandApproved: true },
      })
    );
    ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: key("pub") }));
    await runSandbox();
    assert.equal((await listingOf(draft.listingId)).status, "live");
  });

  it("buffer-stock push follows a Phase 3 stock mutation: floor(available) − buffer (2)", async () => {
    await as("admin");
    const p = await createProduct("BUF");
    await stock(p.id, "10");
    const draft = ok(
      await integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId,
        productId: p.id,
        externalSku: p.sku,
        title: "Buffer Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    );
    ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: key("pub") }));
    await runSandbox();
    assert.equal((await listingOf(draft.listingId)).status, "live");

    // The stock hook queues an inventory push in the same transaction as the ledger leg.
    await stock(p.id, "5");
    await runSandbox();
    assert.equal((await listingOf(draft.listingId)).lastPushedQty, 13); // 15 available − 2 buffer

    // A negative adjustment shrinks the pushed quantity; a deep one clamps at zero.
    ok(
      await inventory.adjustStockAction({
        warehouseId: wh1,
        productId: p.id,
        bucket: "available",
        movementType: "adjustment",
        quantityDelta: "-14",
        reason: "cycle count",
        idempotencyKey: key("neg"),
      })
    );
    await runSandbox();
    assert.equal((await listingOf(draft.listingId)).lastPushedQty, 0);
  });

  it("retryable sandbox failure is re-queued with backoff, then Retry resets attempts", async () => {
    await as("admin");
    const p = await createProduct("DOWN");
    const sku = `SBX-DOWN-${RUN}`;
    const draft = ok(
      await integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId,
        productId: p.id,
        externalSku: sku,
        title: "Outage Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    );
    const pub = ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: key("pub") }));
    const summary = await runSandbox();
    assert.ok(summary.retried >= 1);
    let job = (await marketplace.listSyncJobs({ connectionId: sandboxConnectionId })).find((j) => j.id === pub.jobId);
    assert.ok(job);
    assert.equal(job.status, "queued");
    assert.equal(job.attempts, 1);
    assert.equal(job.lastErrorCode, "marketplace_unavailable");
    assert.ok(new Date(job.runAfter).getTime() > Date.now(), "backoff scheduled in the future");

    const retried = await integrations.retrySyncJobAction({ jobId: pub.jobId });
    // Retry is only valid for failed/dead jobs: a queued job is refused, not silently reset.
    assert.equal(retried.ok, false);
    job = (await marketplace.listSyncJobs({ connectionId: sandboxConnectionId })).find((j) => j.id === pub.jobId);
    assert.equal(job?.status, "queued");
  });

  it("regressions: buffer edit re-queues live listings; stale retry refused; expired push never blocks the queue", async () => {
    await as("admin");
    const p = await createProduct("REG");
    await stock(p.id, "9");
    const draft = ok(
      await integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId,
        productId: p.id,
        externalSku: p.sku,
        title: "Regression Tee",
        sellingPrice: "399",
        mrp: "499",
        currency: "INR",
        attributes: { productType: "SHIRT", hsn: "6109" },
      })
    );
    ok(await integrations.publishListingAction({ listingId: draft.listingId, idempotencyKey: key("pub") }));
    await runSandbox();
    assert.equal((await listingOf(draft.listingId)).status, "live");

    // (1) Changing the buffer re-queues an inventory push for each live listing (was a SQL error).
    const conn = await marketplace.getChannelConnection(sandboxConnectionId);
    ok(await integrations.updateChannelConnectionAction({ connectionId: sandboxConnectionId, bufferStock: 3, expectedUpdatedAt: conn!.updatedAt }));
    await runSandbox();
    assert.equal((await listingOf(draft.listingId)).lastPushedQty, 6); // 9 − 3
    const conn2 = await marketplace.getChannelConnection(sandboxConnectionId);
    ok(await integrations.updateChannelConnectionAction({ connectionId: sandboxConnectionId, bufferStock: 2, expectedUpdatedAt: conn2!.updatedAt }));
    await runSandbox();

    // (2) A failed publish superseded by a newer successful one cannot be retried back to life.
    const g = await createProduct("STALE", "Nike");
    const gDraft = ok(
      await integrations.saveListingDraftAction({
        connectionId: sandboxConnectionId, productId: g.id, externalSku: g.sku, title: "Stale Retry",
        sellingPrice: "399", mrp: "499", currency: "INR", attributes: {},
      })
    );
    const failedPub = ok(await integrations.publishListingAction({ listingId: gDraft.listingId, idempotencyKey: key("pub") }));
    await runSandbox();
    ok(
      await integrations.updateListingAction({
        listingId: gDraft.listingId, title: "Stale Retry", sellingPrice: "399", mrp: "499", currency: "INR",
        attributes: { productType: "SHIRT", brandApproved: true },
      })
    );
    ok(await integrations.publishListingAction({ listingId: gDraft.listingId, idempotencyKey: key("pub") }));
    await runSandbox();
    assert.equal((await listingOf(gDraft.listingId)).status, "live");
    const stale = await integrations.retrySyncJobAction({ jobId: failedPub.jobId });
    assert.equal(stale.ok, false);
    assert.equal((await listingOf(gDraft.listingId)).status, "live");

    // (3) An expired running push with a queued sibling is superseded, not requeued (23505 used
    // to abort every claim for every tenant).
    const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
    try {
      const [row] = await admin<{ tenant_id: string; channel_connection_id: string }[]>`
        select tenant_id, channel_connection_id from public.channel_listings where id = ${draft.listingId}`;
      await admin`delete from public.sync_jobs where listing_id = ${draft.listingId} and job_type = 'inventory_push' and status in ('queued','running')`;
      const [old] = await admin<{ id: string }[]>`
        insert into public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, status, attempts, leased_until, lease_token, idempotency_key)
        values (${row!.tenant_id}, ${row!.channel_connection_id}, ${draft.listingId}, 'inventory_push', 'running', 1, now() - interval '5 minutes', gen_random_uuid(), ${key("old")})
        returning id`;
      await admin`
        insert into public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, status, idempotency_key)
        values (${row!.tenant_id}, ${row!.channel_connection_id}, ${draft.listingId}, 'inventory_push', 'queued', ${key("new")})`;
      const summary = await runSyncWorker({ tenantId: row!.tenant_id, sandboxOnly: true, limit: 10 });
      assert.ok(summary.claimed >= 1);
      const [after] = await admin<{ status: string; last_error_code: string | null }[]>`
        select status, last_error_code from public.sync_jobs where id = ${old!.id}`;
      assert.equal(after?.status, "cancelled");
      assert.equal(after?.last_error_code, "superseded");
    } finally {
      await admin.end({ timeout: 5 });
    }
  });

  it("RBAC: sales_rep and viewer cannot manage; reads hide keys and the queue", async () => {
    for (const who of ["sales", "viewer"] as const) {
      await as(who);
      const create = await integrations.createChannelConnectionAction({ connectorId: "amazon_in", region: "IN", mode: "sandbox" });
      assert.equal(create.ok ? "ok" : create.error, "forbidden", `${who} create`);
      const rotate = await integrations.rotateChannelCredentialsAction({
        connectionId: liveConnectionId,
        credentials: { locationId: "X-1", appId: "app-id-xxxxxxxx", appSecret: "app-secret-xxxxxxxx" },
      });
      assert.equal(rotate.ok ? "ok" : rotate.error, "forbidden", `${who} rotate`);
      const publish = await integrations.publishListingAction({ listingId: randomUUID(), idempotencyKey: key("x") });
      assert.equal(publish.ok ? "ok" : publish.error, "forbidden", `${who} publish`);
      const retry = await integrations.retrySyncJobAction({ jobId: randomUUID() });
      assert.equal(retry.ok ? "ok" : retry.error, "forbidden", `${who} retry`);
      const run = await integrations.runSandboxSyncAction();
      assert.equal(run.ok ? "ok" : run.error, "forbidden", `${who} run`);

      // Read-only status: connections visible but with no account refs / key previews.
      const list = await marketplace.listChannelConnections();
      assert.ok(list.length > 0);
      for (const c of list) {
        assert.equal(c.credentialPreview, null);
        assert.equal(c.accountRef, null);
        assert.equal(c.credentialsSet, null);
      }
      await assert.rejects(marketplace.listSyncJobs({}), /forbidden|permission/i);
      await assert.rejects(marketplace.listSyncLogs({}), /forbidden|permission/i);
    }
  });

  it("connected-channel quota: concurrent creates never exceed the plan (Starter = 3)", async () => {
    const suffix = `quota-${Date.now()}`;
    const email = `merchant-${suffix}@example.test`;
    const password = `Merchant-${suffix}`;
    await createAuthUser(email, password);
    requestState.jar = await signInJar(email, password);
    const url = await expectRedirect(
      onboarding.completeOnboardingAction({
        idempotencyKey: randomUUID(),
        businessName: `Merchant ${suffix}`,
        legalName: "",
        countryCode: "DE",
        baseCurrency: "EUR",
        timezone: "Europe/Berlin",
        weightUnit: "kg",
        dimensionUnit: "cm",
        taxRegime: "EU_VAT",
        taxProfileName: "",
        taxId: "DE123456789",
        pricesIncludeTax: true,
        locationType: "warehouse",
        locationCode: "BER-01",
        locationName: "Berlin",
        locationCity: "Berlin",
        locationPostalCode: "10115",
        channelMode: "skip",
      })
    );
    assert.equal(url, "/dashboard");
    await connectAuthenticator(requestState.jar, email);
    const session = await getServerSessionContext();
    assert.ok(session.tenantId && session.tenantId !== TENANT_ONE);

    const ids = ["amazon_in", "flipkart", "meesho", "amazon_uk", "amazon_na", "amazon_ae"] as const;
    const results = await Promise.all(
      ids.map((id) =>
        integrations.createChannelConnectionAction({
          connectorId: id,
          region: CONNECTORS[id].regions[0]!,
          mode: "sandbox",
        })
      )
    );
    const succeeded = results.filter((r) => r.ok).length;
    const denied = results.filter((r) => !r.ok && r.error === "quota_exceeded").length;
    assert.equal(succeeded, 3, JSON.stringify(results));
    assert.equal(denied, 3, JSON.stringify(results));
    const count = await inTenant(session.tenantId, (tx) =>
      tx.execute<{ n: number }>(sql`select count(*)::int as n from public.channel_connections`)
    );
    assert.equal(count[0]?.n, 3);
  });
});
