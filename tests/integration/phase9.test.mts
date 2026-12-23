/**
 * Integration: Phase 9 backend with real Supabase sessions, the real server actions and the separate
 * ai_login pool (only Next's request plumbing is stubbed): Copilot on the sandbox simulator with SQL run by
 * Postgres, role scoping, credit races and refunds, digests, forecast -> draft PO, listing copy, bill reading,
 * CSV export and the admin credit grant. Mutates the local database only (`npm run test:db` resets it).
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.99" }) },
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

// Read by postgres.js: give up on a dropped connect after 5 s instead of 30 s.
process.env.PGCONNECT_TIMEOUT ??= "5";
const { getClient, withSessionTenant } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const { getServerSessionContext, hasTenantSession } = await import("@/lib/auth/server");
const ai = await import("@/app/(dashboard)/ai/actions");
const q = await import("@/lib/ai/queries");
const { closeAiPool, runReadOnlyQuery } = await import("@/lib/ai/readonly-db");
const { AI_VIEWS, AI_VIEW_NAMES } = await import("@/lib/ai/views");
const { guardSql } = await import("@/lib/ai/sql-guard");
const { SANDBOX_TEMPLATES } = await import("@/adapters/ai/sandbox");
const { seededInt } = await import("@/lib/reconciliation/seeded");
const exportRoute = await import("@/app/api/ai/messages/[messageId]/export/route");
const workerRoute = await import("@/app/api/notifications/worker/route");
const admin = await import("@/app/admin/actions");
const platform = await import("@/lib/platform/queries");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

// @ts-expect-error -- plain ESM dev script without type declarations
const { wakeDatabase } = (await import("../../scripts/local-env.mjs")) as { wakeDatabase: (url: string) => Promise<void> };

const owner = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
const jars = new Map<string, CookieJar>();
let creds: Map<string, { email: string; password: string }>;

async function as(who: string): Promise<void> {
  let jar = jars.get(who);
  if (!jar) {
    const c = creds.get(who);
    assert.ok(c, `dev user ${who}`);
    jar = await signInJar(c.email, c.password);
    jars.set(who, jar);
  }
  requestState.jar = jar;
}
async function rows<T extends Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  return (await owner.unsafe(query, params as never[])) as unknown as T[];
}
function ok<T>(res: { ok: boolean; data?: T }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.data as T;
}
function denied(res: { ok: boolean; error?: string; detail?: string | null }, error: string, detail?: string): void {
  assert.equal(res.ok, false, "expected a refusal");
  assert.equal(res.error, error, JSON.stringify(res));
  if (detail) assert.equal(res.detail, detail);
}
async function session() {
  const ctx = await getServerSessionContext();
  assert.ok(hasTenantSession(ctx));
  return ctx;
}
const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it9-${label}-${randomUUID()}`;
const ask = (question: string, over: object = {}) => ai.askCopilotAction({ question, requestKey: key("ask"), ...over });
const usage = async () => (await rows<{ used: string; open: string }>(
  "select coalesce(sum(credits_used), 0) as used, count(*) filter (where status = 'reserved') as open from public.ai_usage_logs where tenant_id = $1", [TENANT_ONE]))[0];

let warehouseId: string;
let supplierId: string;
let lossId: string;
let kitId: string;
const SKU = `P9-${RUN}`;

/**
 * Opens every pool connection one by one and retries dropped ones: the Docker port proxy on Windows loses cold
 * connects, more so when the machine is short of memory.
 */
async function warm(size: number, sleep: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const held: Promise<unknown>[] = [];
    for (let i = 0; i < size; i++) {
      held.push(sleep());
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    const failed = (await Promise.allSettled(held)).find((r) => r.status === "rejected");
    if (!failed) return;
    if (attempt === 6) throw failed.reason;
  }
}
const warmPool = () => warm(10, () => getClient()`select pg_sleep(1.6)`);
async function warmAiPool(): Promise<void> {
  const s = await session();
  await warm(4, () => runReadOnlyQuery(s, "select pg_catalog.pg_sleep(1)::text as x", ["v_inventory_velocity"], 1));
}

before(async () => {
  await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
  await warmPool();
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  await owner`update public.tenants set sandbox_mode = true where id = ${TENANT_ONE}`;
  warehouseId = (await rows<{ id: string }>("select id from public.warehouses where tenant_id = $1 order by created_at limit 1", [TENANT_ONE]))[0].id;
  [{ id: lossId }] = await rows<{ id: string }>(
    `insert into public.products (tenant_id, sku, name, brand, category, hsn_sac, cost_price, mrp, selling_price) values ($1, $2, '=Loss maker', 'Acme', 'Kitchen', '732393', 100, 300, 250) returning id`, [TENANT_ONE, SKU]);
  [{ id: kitId }] = await rows<{ id: string }>(
    `insert into public.products (tenant_id, sku, name, is_bundle, track_inventory, selling_price) values ($1, $2, 'Phase 9 kit', true, false, 400) returning id`, [TENANT_ONE, `${SKU}-KIT`]);
  await rows("insert into public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) values ($1, $2, $3, 2)", [TENANT_ONE, kitId, lossId]);
  await rows(`insert into public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
    values ($1, $2, $3, 'available', 40, 0, 'opening', $4), ($1, $2, $3, 'available', -30, 0, 'sale', $5)`, [TENANT_ONE, warehouseId, lossId, `${RUN}-o`, `${RUN}-s`]);
  const [{ id: orderId }] = await rows<{ id: string }>(
    `insert into public.orders (tenant_id, channel, currency, external_order_id, subtotal, grand_total, status, placed_at) values ($1, 'shopify', 'INR', $2, 1500, 1500, 'delivered', now()) returning id`, [TENANT_ONE, `P9-${RUN}`]);
  await rows(`insert into public.order_items (tenant_id, order_id, line_no, product_id, sku, name, quantity, unit_price, taxable_value, line_total) values ($1, $2, 1, $3, $4, 'Loss maker', 30, 50, 1500, 1500)`,
    [TENANT_ONE, orderId, lossId, SKU]);
  // A second loser: one row is shown as a table, two or more as a bar chart.
  await rows(`with p as (insert into public.products (tenant_id, sku, name, cost_price, selling_price) values ($1, $3, 'Small loss', 10, 8) returning id)
    insert into public.order_items (tenant_id, order_id, line_no, product_id, sku, name, quantity, unit_price, taxable_value, line_total) select $1, $2, 2, p.id, $3, 'Small loss', 1, 8, 8, 8 from p`,
    [TENANT_ONE, orderId, `${SKU}-B`]);
  [{ id: supplierId }] = await rows<{ id: string }>("insert into public.suppliers (tenant_id, name, currency, lead_time_days) values ($1, $2, 'INR', 5) returning id", [TENANT_ONE, `Bill Co ${RUN}`]);
  await rows("insert into public.supplier_products (tenant_id, supplier_id, product_id, supplier_sku, default_price, is_preferred) values ($1, $2, $3, $4, 90, true)", [TENANT_ONE, supplierId, lossId, `S-${RUN}`]);
});

after(async () => {
  await owner`update public.tenants set sandbox_mode = false where id = ${TENANT_ONE}`;
  await owner`delete from public.platform_overrides where tenant_id = ${TENANT_ONE} and metric_key = 'ai_credits'`;
  await owner.end();
  await closeAnonymousPools();
  await closeAiPool();
  await getClient().end({ timeout: 5 });
});

describe("copilot", () => {
  let conversationId: string;
  let messageId: string;

  it("answers from SQL that Postgres ran on the caller's rows", async () => {
    await as("admin");
    const before = await usage();
    const res = ok(await ask("Which SKUs lose money?"));
    conversationId = res.conversationId;
    messageId = res.message.id;
    const { message } = res;
    assert.equal(message.sandbox, true);
    assert.equal(message.provider, "sandbox");
    assert.deepEqual(message.views, ["v_sku_profitability"]);
    const cols = message.result!.columns.map((c) => c.name);
    const row = message.result!.rows.find((r) => r[cols.indexOf("sku")] === SKU);
    assert.ok(row, "the losing SKU is listed");
    assert.equal(row[cols.indexOf("net_profit_30d")], "-1500"); // 1500 revenue - 30 x 100 cost
    assert.equal(message.result!.columns[cols.indexOf("net_profit_30d")].type, "number");
    assert.equal(message.chart!.type, "bar");
    assert.match(message.sql!, /limit 20$/);
    const now = await usage();
    assert.equal(Number(now.used) - Number(before.used), 1);
    assert.equal(now.open, "0");
  });

  it("every simulator template runs against the live views, and the catalog matches them", async () => {
    await as("admin");
    const s = await session();
    for (const t of SANDBOX_TEMPLATES) {
      const g = guardSql(t.sql, AI_VIEW_NAMES);
      assert.ok(g.ok);
      const out = await runReadOnlyQuery(s, g.sql, g.views, g.limit);
      assert.deepEqual(out.columns.map((c) => c.name), g.columns, t.title);
    }
    for (const view of AI_VIEW_NAMES) {
      const names = Object.keys(AI_VIEWS[view].columns);
      for (let i = 0; i < names.length; i += 20) {
        const g = guardSql(`SELECT ${names.slice(i, i + 20).join(", ")} FROM ${view}`, AI_VIEW_NAMES);
        assert.ok(g.ok, view);
        await runReadOnlyQuery(s, g.sql, g.views, 1);
      }
    }
  });

  it("the executor itself is read only, single statement, time limited and role checked", async () => {
    await as("admin");
    const s = await session();
    const run = (sql: string, views = AI_VIEW_NAMES as readonly (typeof AI_VIEW_NAMES)[number][]) => runReadOnlyQuery(s, sql, views, 200);
    // Raw text on purpose: what Postgres does if the guard were ever bypassed.
    await assert.rejects(run("select sku from public.products"), { code: "OM091" });
    await assert.rejects(run("select 1) as q; delete from public.products; select * from (select 1"), { code: "OM091" });
    await assert.rejects(run("select set_config('role', 'postgres', true) as r, count(*) from public.products"), { code: "OM091" });
    const started = Date.now();
    await assert.rejects(run("select pg_catalog.pg_sleep(20)::text as x"), { code: "OM091", detail: "timeout" });
    assert.ok(Date.now() - started < 9000);
    await as("viewer");
    await assert.rejects(runReadOnlyQuery(await session(), "select count(*) as n from public.v_sku_profitability", ["v_sku_profitability"], 1), { code: "OM094" });
    // Even with a false view list, the view shows this role nothing.
    const out = await runReadOnlyQuery(await session(), "select count(*) as n from public.v_sku_profitability", ["v_inventory_velocity"], 1);
    assert.equal(String(out.rows[0][0]), "0");
  });

  it("replays a repeated submit without a second charge, and continues a conversation", async () => {
    await as("admin");
    const requestKey = key("replay");
    const first = ok(await ai.askCopilotAction({ question: "RTO rate by channel", requestKey, conversationId }));
    const before = await usage();
    const again = ok(await ai.askCopilotAction({ question: "RTO rate by channel", requestKey, conversationId }));
    assert.equal(again.replayed, true);
    assert.equal(again.message.id, first.message.id);
    assert.equal((await usage()).used, before.used);
    const detail = await q.getAiConversation(conversationId);
    assert.deepEqual(detail!.messages.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
    assert.ok((await q.listAiConversations()).some((c) => c.id === conversationId));
  });

  it("types every failure and refunds it", async () => {
    await as("admin");
    const before = await usage();
    denied(await ask("[sandbox:error] profit"), "ai_provider_error", "unavailable");
    denied(await ask("[sandbox:schema] profit"), "ai_provider_error", "schema_enforcement_failed");
    denied(await ask("[sandbox:bad-sql] profit"), "ai_sql_rejected");
    assert.deepEqual(await usage(), before);
    assert.ok(ok(await ask("[sandbox:retry-sql] profit")).message.result);
    denied(await ask("hi"), "invalid_input");
    denied(await ask("Top profit?", { conversationId: randomUUID() }), "not_found");
    denied(await ask("Top profit?", { tenantId: TENANT_ONE }), "invalid_input");
  });

  it("keeps cost data from cost-blind roles", async () => {
    for (const who of ["sales", "warehouse", "viewer"]) {
      await as(who);
      const res = ok(await ask("Which SKUs make the most profit?"));
      assert.equal(res.message.result, null, who);
      assert.equal(res.message.sql, null, who);
      denied(await ask("[sandbox:forbidden]"), "ai_view_forbidden");
      assert.equal(await q.getAiConversation(conversationId), null, "another user's conversation");
    }
    denied(await ai.generateAiDigestAction({}), "forbidden");
    denied(await ai.runDemandForecastAction({ requestKey: key("f") }), "forbidden");
    denied(await ai.optimizeCrossListingAction({ productId: lossId, marketplace: "amazon", requestKey: key("l") }), "forbidden");
    const form = new FormData();
    denied(await ai.extractSupplierBillAction(form), "forbidden");
    await assert.rejects(q.getAiUsageOverview());
    await assert.rejects(q.getLatestAiDigest());
    const status = await q.getAiStatus();
    assert.deepEqual([...status.views].sort(), ["v_channel_rto_metrics", "v_inventory_velocity"]);
  });

  it("exports formula-safe CSV to the owner only, and logs it", async () => {
    await as("admin");
    const call = (id: string) => exportRoute.GET(new Request("http://localhost/x"), { params: Promise.resolve({ messageId: id }) });
    const res = await call(messageId);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-disposition")!, /attachment; filename="copilot-/);
    const csv = await res.text();
    assert.ok(csv.includes(`${SKU},'=Loss maker,`), csv.slice(0, 300));
    assert.ok(csv.includes(",-1500,"), "negative numbers stay numeric");
    const [log] = await rows<{ n: string }>("select count(*) as n from public.audit_logs where action = 'export.csv' and entity_id = $1", [messageId]);
    assert.equal(log.n, "1");
    assert.equal((await call("nope")).status, 404);
    await as("ops");
    assert.equal((await call(messageId)).status, 404);
    requestState.jar = new CookieJar();
    assert.equal((await call(messageId)).status, 401);
  });

  it("deletes a conversation once, with an action log", async () => {
    await as("ops");
    denied(await ai.deleteAiConversationAction({ conversationId }), "not_found");
    await as("admin");
    assert.equal((await ai.deleteAiConversationAction({ conversationId })).ok, true);
    denied(await ai.deleteAiConversationAction({ conversationId }), "not_found");
    const [log] = await rows<{ n: string }>("select count(*) as n from public.audit_logs where action = 'ai.conversation_deleted' and entity_id = $1", [conversationId]);
    assert.equal(log.n, "1");
  });
});

describe("credits", () => {
  it("parallel requests cannot overspend; exhaustion is OM090 and an admin grant lifts it", async () => {
    await as("admin");
    await wakeDatabase(process.env.MIGRATION_DATABASE_URL!);
    await Promise.all([warmPool(), warmAiPool()]);
    const used = Number((await rows<{ n: string }>("select coalesce(sum(credits_used), 0) as n from public.ai_usage_logs where tenant_id = $1 and created_at >= date_trunc('month', now(), 'UTC')", [TENANT_ONE]))[0].n);
    await as("admin");
    const override = { tenantId: TENANT_ONE, metric: "ai_credits" as const, reason: "integration test" };
    // Grants from earlier runs would lift the limit set below.
    await rows("update public.ai_credit_balances set bonus_credits = 0 where tenant_id = $1", [TENANT_ONE]);
    const { bonus } = (await platform.getPlatformUsage({ pageSize: 100 })).rows.filter((r) => r.id === TENANT_ONE).map((r) => ({ bonus: r.aiBonus }))[0];
    try {
      ok(await admin.adminSetQuotaOverrideAction({ ...override, mode: "set", limit: Math.max(used + 3 - bonus, 0) }));

      await as("admin");
      const results = await Promise.all(Array.from({ length: 6 }, () => ask("Dead stock?")));
      assert.equal(results.filter((r) => r.ok).length, 3);
      for (const r of results) if (!r.ok) denied(r, "ai_credits_exhausted", "ai_credits");
      assert.equal((await q.getAiStatus()).credits!.remaining, 0);

      const grantKey = `it9-grant-${randomUUID()}`;
      await as("ops");
      denied(await admin.adminGrantAiCreditsAction({ tenantId: TENANT_ONE, credits: 5, reason: "integration test", requestKey: grantKey }), "forbidden");
      await as("admin");
      denied(await admin.adminGrantAiCreditsAction({ tenantId: TENANT_ONE, credits: 0, reason: "integration test", requestKey: grantKey }), "invalid_input");
      denied(await admin.adminGrantAiCreditsAction({ tenantId: TENANT_ONE, credits: 2, reason: "integration test", requestKey: "short" }), "invalid_input");
      const grant = ok(await admin.adminGrantAiCreditsAction({ tenantId: TENANT_ONE, credits: 2, reason: "integration test", requestKey: grantKey }));
      assert.equal(grant.remaining, 2);
      assert.equal(grant.replayed, false);
      const retry = ok(await admin.adminGrantAiCreditsAction({ tenantId: TENANT_ONE, credits: 2, reason: "integration test", requestKey: grantKey }));
      assert.equal(retry.replayed, true);
      assert.equal(retry.remaining, 2, "a retried grant adds nothing");
      denied(await admin.adminGrantAiCreditsAction({ tenantId: TENANT_ONE, credits: 3, reason: "integration test", requestKey: grantKey }), "idempotency_conflict");
      const row = (await platform.getPlatformUsage({ pageSize: 100 })).rows.find((r) => r.id === TENANT_ONE)!;
      assert.equal(row.aiCredits, used + 3);
      assert.equal(row.aiBonus, bonus + 2);
      assert.ok(row.aiRequests >= row.aiSimulated && row.aiSimulated > 0);
      await as("admin");
      assert.equal(ok(await ask("Dead stock?")).creditsRemaining, 1);
    } finally {
      await as("admin");
      ok(await admin.adminSetQuotaOverrideAction({ ...override, mode: "clear" }));
    }
  });

  it("the same key sent twice at once runs once", async () => {
    await as("admin");
    const requestKey = key("race");
    const res = await Promise.all([1, 2].map(() => ai.askCopilotAction({ question: "Quote pipeline", requestKey })));
    const messages = await rows<{ n: string }>("select count(*) as n from public.ai_messages where request_key = $1 and role = 'assistant'", [requestKey]);
    assert.equal(messages[0].n, "1");
    for (const r of res) if (!r.ok) denied(r, "idempotency_conflict");
  });

  it("a live workspace without a live provider fails closed before spending anything", async () => {
    await owner`update public.tenants set sandbox_mode = false where id = ${TENANT_ONE}`;
    const provider = process.env.AI_PROVIDER;
    process.env.AI_PROVIDER = "anthropic";
    try {
      await as("admin");
      const before = await rows("select count(*) as n from public.ai_usage_logs where tenant_id = $1", [TENANT_ONE]);
      denied(await ask("Top profit?"), "ai_live_not_enabled", "ai_live_not_enabled");
      const digest = ok(await ai.generateAiDigestAction({ kind: "weekly", refresh: true }));
      assert.equal(digest.digest.source, "deterministic");
      assert.equal(digest.textIssue!.error, "ai_live_not_enabled");
      assert.deepEqual(await rows("select count(*) as n from public.ai_usage_logs where tenant_id = $1", [TENANT_ONE]), before);
      assert.equal((await q.getAiStatus()).routing[0].blockedBy, "ai_live_not_enabled");
    } finally {
      process.env.AI_PROVIDER = provider;
      await owner`update public.tenants set sandbox_mode = true where id = ${TENANT_ONE}`;
    }
  });
});

describe("digest", () => {
  it("builds once, adds wording, then serves the cache for free", async () => {
    await as("ops");
    const first = ok(await ai.generateAiDigestAction({ kind: "daily", refresh: true }));
    assert.equal(first.textIssue, null);
    assert.equal(first.digest.source, "ai");
    const loss = first.digest.summary.findings.find((f) => f.type === "negative_margin")!;
    const item = loss.items.find((i) => i.label === SKU)!;
    assert.equal(item.value, "-1500.00");
    assert.equal(item.link, `/catalog?productId=${lossId}`);
    const before = await usage();
    const again = ok(await ai.generateAiDigestAction({ kind: "daily" }));
    assert.equal(again.cached, true);
    assert.equal(again.digest.narrative, first.digest.narrative);
    assert.equal((await usage()).used, before.used);
    assert.equal((await q.getLatestAiDigest("daily"))!.id, first.digest.id);
  });

  it("the cron worker builds missing digests without credits", async () => {
    await owner`delete from public.ai_insights_digests where tenant_id = ${TENANT_ONE} and kind = 'daily'`;
    const before = await usage();
    const res = await workerRoute.POST(new Request("http://localhost/api/notifications/worker", { method: "POST", headers: { authorization: `Bearer ${process.env.SYNC_WORKER_SECRET}` } }));
    assert.equal(res.status, 200);
    const [d] = await rows<{ source: string; findings_count: number }>("select source, findings_count from public.ai_insights_digests where tenant_id = $1 and kind = 'daily'", [TENANT_ONE]);
    assert.equal(d.source, "deterministic");
    assert.ok(d.findings_count > 0);
    assert.deepEqual(await usage(), before);
    const [log] = await rows<{ n: string }>("select count(*) as n from public.audit_logs where tenant_id = $1 and action = 'ai.digest_scheduled'", [TENANT_ONE]);
    assert.ok(Number(log.n) >= 1);
  });
});

describe("forecast", () => {
  it("forecasts components, explains, and turns into an unsent draft PO exactly once", async () => {
    await as("ops");
    denied(await ai.runDemandForecastAction({ horizonDays: 3, requestKey: key("f") }), "invalid_input");
    const { run, textIssue } = ok(await ai.runDemandForecastAction({ horizonDays: 30, safetyDays: 7, productIds: [lossId, kitId], requestKey: key("f") }));
    assert.equal(textIssue, null);
    assert.deepEqual(run.items.map((i) => i.sku), [SKU]); // the combo itself is never bought
    const item = run.items[0];
    // 30 sold in 30 days, all history: 1 a day x (5 + 30 + 7) - 10 in stock
    assert.deepEqual([item.dailyRate, item.daysOfCover, item.recommendedQty, item.unitPrice, item.urgency], ["1.00", "10.0", "32", "90", "soon"]);
    assert.equal((await q.getForecastRun(run.id))!.items[0].explanation, item.explanation);
    assert.ok((await q.listForecastRuns()).some((r) => r.id === run.id && r.totals.toOrder === 1));

    const input = { forecastRunId: run.id, supplierId, warehouseId, idempotencyKey: key("po") };
    const po = ok(await ai.createDraftPoFromForecastAction(input));
    assert.equal(po.status, "draft");
    const [stored] = await rows<{ status: string; sent_at: Date | null; qty: string }>(
      "select o.status, o.sent_at, i.quantity_ordered::text as qty from public.purchase_orders o join public.purchase_order_items i on i.purchase_order_id = o.id where o.id = $1", [po.purchaseOrderId]);
    assert.deepEqual([stored.status, stored.sent_at, Number(stored.qty)], ["draft", null, 32]);
    const again = ok(await ai.createDraftPoFromForecastAction(input));
    assert.deepEqual([again.purchaseOrderId, again.replayed], [po.purchaseOrderId, true]);
    const logs = await rows<{ metadata: { source: string } }>("select metadata from public.audit_logs where action = 'purchase_order.created' and entity_id = $1", [po.purchaseOrderId]);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].metadata.source, "ai_forecast");

    denied(await ai.createDraftPoFromForecastAction({ ...input, idempotencyKey: key("po"), lines: [{ productId: kitId, quantity: "1", unitPrice: "1" }] }), "invalid_input", "lines");
    denied(await ai.createDraftPoFromForecastAction({ ...input, idempotencyKey: key("po"), forecastRunId: randomUUID() }), "not_found");
    await as("warehouse");
    denied(await ai.createDraftPoFromForecastAction({ ...input, idempotencyKey: key("po") }), "forbidden");
  });

  it("without AI text it costs nothing", async () => {
    await as("ops");
    const before = await usage();
    const { run } = ok(await ai.runDemandForecastAction({ explain: false, requestKey: key("f") }));
    assert.equal(run.provider, null);
    assert.deepEqual(await usage(), before);
  });
});

describe("listing optimizer and supplier bill", () => {
  it("drafts listing copy with compliance issues and changes nothing", async () => {
    await as("ops");
    const before = await rows("select updated_at from public.products where id = $1", [lossId]);
    const amazon = ok(await ai.optimizeCrossListingAction({ productId: lossId, marketplace: "amazon", requestKey: key("l") }));
    assert.equal(amazon.connectorId, "amazon_in");
    assert.deepEqual(amazon.attributes.find((a) => a.key === "hsn"), { key: "hsn", value: "732393", required: true, needsReview: false });
    assert.equal(amazon.attributes.find((a) => a.key === "productType")!.needsReview, true);
    assert.deepEqual(amazon.issues, []);
    const flipkart = ok(await ai.optimizeCrossListingAction({ productId: lossId, marketplace: "flipkart", requestKey: key("l") }));
    assert.ok(flipkart.issues.some((i) => i.code === "missing_fsn"));
    for (const marketplace of ["shopify", "woocommerce"] as const) ok(await ai.optimizeCrossListingAction({ productId: lossId, marketplace, requestKey: key("l") }));
    assert.deepEqual(await rows("select updated_at from public.products where id = $1", [lossId]), before);
    assert.ok(!JSON.stringify(amazon).includes("cost"));
    denied(await ai.optimizeCrossListingAction({ productId: randomUUID(), marketplace: "amazon", requestKey: key("l") }), "not_found");
  });

  it("reads a bill into a reviewed draft and refuses files that are not bills", async () => {
    await as("ops");
    const form = (bytes: string | Uint8Array, name = "bill.pdf", type = "application/pdf") => {
      const f = new FormData();
      f.set("file", new File([bytes as BlobPart], name, { type }));
      f.set("supplierId", supplierId);
      f.set("requestKey", key("ocr"));
      return f;
    };
    const res = await ai.extractSupplierBillAction(form("<script>alert(1)</script>"));
    denied(res, "invalid_input");
    assert.deepEqual((res as { fieldErrors?: object }).fieldErrors, { file: ["unsupported_type"] });
    denied(await ai.extractSupplierBillAction(form(new Uint8Array(5 * 1024 * 1024 + 1))), "invalid_input");
    denied(await ai.extractSupplierBillAction(form("%PDF-1.4 x", "[sandbox:not-a-bill].pdf")), "ai_provider_error", "not_a_bill");
    const orders = await rows("select count(*) as n from public.purchase_orders where tenant_id = $1", [TENANT_ONE]);
    // The simulator bills three of the first 20 SKUs from a point chosen by the file's hash, the first one 12% dearer.
    // Only a SKU with a cost price can show that, so write a file that starts at one.
    const samples = await rows<{ priced: boolean }>(
      "select coalesce(cost_price, 0) > 0 as priced from public.products where tenant_id = $1 and deleted_at is null and not is_bundle order by sku limit 20", [TENANT_ONE]);
    assert.ok(samples.some((p) => p.priced));
    let content = "";
    for (let i = 0; !content; i++) {
      const candidate = `%PDF-1.4 ${RUN} ${i}`;
      if (samples[seededInt(createHash("sha256").update(candidate).digest("hex"), samples.length)]!.priced) content = candidate;
    }
    const bill = ok(await ai.extractSupplierBillAction(form(content)));
    assert.equal(bill.supplier!.id, supplierId);
    assert.equal(bill.sandbox, true);
    assert.ok(bill.lines.some((l) => l.match));
    assert.ok(bill.warnings.includes("unmatched_lines")); // packing charges
    assert.ok(bill.warnings.includes("price_increase"));
    const { purchaseOrderSaveSchema } = await import("@/lib/procurement/schemas");
    assert.equal(purchaseOrderSaveSchema.safeParse({ ...bill.purchaseOrderDraft, warehouseId, idempotencyKey: key("po") }).success, true);
    assert.deepEqual(await rows("select count(*) as n from public.purchase_orders where tenant_id = $1", [TENANT_ONE]), orders);
  });
});

describe("usage overview", () => {
  it("adds up, for managers only, and nothing is left reserved", async () => {
    await as("admin");
    const o = await q.getAiUsageOverview(30);
    assert.equal(o.byFeature.reduce((n, f) => n + f.credits, 0), o.byDay.reduce((n, d) => n + d.credits, 0));
    assert.ok(o.recent.length > 0 && o.recent.every((r) => r.status !== "reserved"));
    const s = await session();
    // Direct writes stay closed to the app role.
    await assert.rejects(withSessionTenant(s, async (tx) => {
      const { sql } = await import("drizzle-orm");
      await tx.execute(sql`update public.ai_credit_balances set bonus_credits = 1000000`);
    }));
  });
});
