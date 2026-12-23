/**
 * Integration: Phase 8 backend with real Supabase sessions, real withTenant() transactions and the
 * real server actions (only Next's request plumbing is stubbed):
 *   procurement to stock and WAC, cost-blind receiving, payables, settlements, freight, risk,
 *   the super-admin control plane and audited impersonation.
 * Mutates the local database only (`npm run test:db` resets it).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: { cookies: async () => requestState.jar, headers: async () => new Headers({ "x-forwarded-for": "203.0.113.88" }) },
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
const SANDBOX = "b0000000-0000-4000-8000-000000000002";

const { getClient, withSessionTenant } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const { getServerSessionContext, hasTenantSession } = await import("@/lib/auth/server");
const { IMPERSONATION_COOKIE } = await import("@/lib/platform/impersonation-cookie");
const platform = await import("@/lib/platform/queries");
const admin = await import("@/app/admin/actions");
const workerRoute = await import("@/app/api/notifications/worker/route");
const endedRoute = await import("@/app/api/admin/impersonation/ended/route");
const shell = await import("@/app/(dashboard)/actions");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const procurement = await import("@/app/(dashboard)/procurement/actions");
const pq = await import("@/lib/procurement/queries");
const reconciliation = await import("@/app/(dashboard)/reconciliation/actions");
const rq = await import("@/lib/reconciliation/queries");
const settlementExport = await import("@/app/(dashboard)/reconciliation/settlements/[settlementId]/export/route");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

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
function denied(res: { ok: boolean; error?: string }, error: string): void {
  assert.equal(res.ok, false, "expected a refusal");
  assert.equal(res.error, error, JSON.stringify(res));
}
const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it8-${label}-${randomUUID()}`;
const today = new Date().toISOString().slice(0, 10);
const auditCount = async (action: string, entityId: string) =>
  Number((await rows<{ n: string }>("select count(*) as n from public.audit_logs where action = $1 and entity_id = $2", [action, entityId]))[0].n);

let warehouseId: string;
let productId: string;
let supplierId: string;

/** Serial connects: the Docker port proxy on Windows drops simultaneous cold connects. */
async function warmPool(): Promise<void> {
  const held: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    held.push(getClient()`select pg_sleep(1.5)`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await Promise.all(held);
}

before(async () => {
  await warmPool();
  creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
  await owner`update public.tenants set sandbox_mode = true where id = ${TENANT_ONE}`;
  // A run that stopped half-way leaves its support session open for up to 30 minutes.
  await owner`update public.impersonation_sessions set ended_at = now(), end_reason = 'stopped' where ended_at is null`;
  warehouseId = (await rows<{ id: string }>("select id from public.warehouses where tenant_id = $1 order by created_at limit 1", [TENANT_ONE]))[0].id;
  const product = await rows<{ id: string }>(
    `insert into public.products (tenant_id, sku, name, cost_price, selling_price) values ($1, $2, 'Phase 8 item', 100, 250) returning id`,
    [TENANT_ONE, `P8-${RUN}`]
  );
  productId = product[0].id;
});

after(async () => {
  await owner`update public.tenants set sandbox_mode = false where id = ${TENANT_ONE}`;
  await owner`update public.tenants set suspended_at = null where id = ${SANDBOX}`;
  await owner.end();
  await closeAnonymousPools();
  await getClient().end({ timeout: 5 });
});

describe("procurement", () => {
  let poId: string;
  let itemId: string;

  it("manager creates a supplier and a foreign-currency purchase order; a replay returns the same one", async () => {
    await as("ops");
    const supplier = { name: `Acme ${RUN}`, currency: "USD", contact: { email: "sales@acme.test" }, products: [{ productId, defaultPrice: "2", isPreferred: true }] };
    supplierId = ok(await procurement.saveSupplierAction(supplier)).supplierId;
    const duplicate = await procurement.saveSupplierAction(supplier);
    denied(duplicate, "duplicate");
    assert.deepEqual((duplicate as { fieldErrors?: unknown }).fieldErrors, { name: ["duplicate"] });

    const input = {
      idempotencyKey: key("po"), supplierId, warehouseId, currency: "USD", exchangeRate: "80", shippingTotal: "10",
      lines: [{ productId, quantity: "20", unitPrice: "2" }],
    };
    const po = ok(await procurement.savePurchaseOrderAction(input));
    assert.match(po.poNumber, /^PO-\d{6}$/);
    assert.equal(po.total, "50.0000");
    const again = ok(await procurement.savePurchaseOrderAction(input));
    assert.deepEqual([again.purchaseOrderId, again.replayed], [po.purchaseOrderId, true]);
    assert.equal(await auditCount("purchase_order.created", po.purchaseOrderId), 1);
    poId = po.purchaseOrderId;

    const detail = await pq.getPurchaseOrder(poId);
    assert.ok(detail);
    assert.equal(detail.lines[0].landedUnitCostBase, "200.0000"); // (40 + 10) / 20 * 80
    denied(await procurement.deleteSupplierAction({ supplierId, expectedUpdatedAt: (await pq.getSupplier(supplierId))!.updatedAt }), "supplier_in_use");
    denied(await procurement.transitionPurchaseOrderAction({ purchaseOrderId: poId, action: "send", expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }), "stale");
    ok(await procurement.transitionPurchaseOrderAction({ purchaseOrderId: poId, action: "send", expectedUpdatedAt: detail.updatedAt }));
  });

  it("warehouse staff receive without seeing a cost, and the average cost is recalculated", async () => {
    await as("warehouse");
    await assert.rejects(pq.getPurchaseOrder(poId), /procurement\.view/);
    await assert.rejects(pq.getInventoryValuation(), /valuation\.view/);
    denied(await procurement.saveSupplierAction({ name: "x", currency: "USD" }), "forbidden");
    const list = await pq.listReceivableOrders({ q: `Acme ${RUN}` });
    const detail = await pq.getReceivingDetail(poId);
    assert.ok(detail);
    itemId = detail.lines[0].itemId;
    const receive = { purchaseOrderId: poId, idempotencyKey: key("rcv"), lines: [{ itemId, quantity: "5" }] };
    const first = ok(await procurement.receivePurchaseOrderAction(receive));
    assert.equal(first.status, "partially_received");
    assert.equal(first.lines[0].remaining, "15.0000");
    assert.equal(ok(await procurement.receivePurchaseOrderAction(receive)).replayed, true);
    denied(await procurement.receivePurchaseOrderAction({ ...receive, idempotencyKey: key("rcv"), lines: [{ itemId, quantity: "16" }] }), "over_receive");
    const visible = JSON.stringify([list, detail, first, await pq.getReceivingDetail(poId)]);
    assert.doesNotMatch(visible, /price|cost|currency|USD|"total"|200\.0000/i);

    const [p] = await rows<{ cost: string }>("select cost_price::text as cost from public.products where id = $1", [productId]);
    assert.equal(p.cost, "200.0000", "first stock takes the landed cost");
    const log = await rows<{ v: string }>("select (new_values || metadata)::text as v from public.audit_logs where action = 'purchase_order.received' and entity_id = $1", [poId]);
    assert.equal(log.length, 1);
    assert.doesNotMatch(log[0].v, /cost|price|200\.0/i);
  });

  it("completes the order and pays it; overpaying and voiding as ops are refused", async () => {
    await as("ops");
    const done = ok(await procurement.receivePurchaseOrderAction({ purchaseOrderId: poId, idempotencyKey: key("rcv"), lines: [{ itemId, quantity: "15" }] }));
    assert.equal(done.status, "completed");
    const pay = { purchaseOrderId: poId, amount: "30", method: "bank_transfer" as const, paidAt: today, idempotencyKey: key("pay") };
    const paid = ok(await procurement.recordSupplierPaymentAction(pay));
    assert.equal(paid.balanceDue, "20.0000");
    assert.equal(ok(await procurement.recordSupplierPaymentAction(pay)).replayed, true);
    denied(await procurement.recordSupplierPaymentAction({ ...pay, amount: "20.01", idempotencyKey: key("pay") }), "payment_mismatch");
    const ap = await pq.getPayablesReport({ q: `Acme ${RUN}` });
    assert.deepEqual([ap.page.rows[0].balanceDue, ap.page.rows[0].baseBalanceDue], ["20.0000", "1600.0000"]);
    assert.ok(ap.summary.some((s) => s.currency === "USD"));
    const valuation = await pq.getInventoryValuation({ q: `P8-${RUN}` });
    assert.deepEqual([valuation.rows[0].onHand, valuation.rows[0].wacValue, valuation.rows[0].fifoValue], ["20.0000", "4000.0000", "4000.0000"]);
    assert.ok(Array.isArray((await pq.getReceivablesReport()).summary));
    denied(await procurement.voidSupplierPaymentAction({ paymentId: paid.paymentId, reason: "wrong bank" }), "forbidden");
    await as("admin");
    ok(await procurement.voidSupplierPaymentAction({ paymentId: paid.paymentId, reason: "wrong bank" }));
    denied(await procurement.voidSupplierPaymentAction({ paymentId: paid.paymentId, reason: "wrong bank" }), "document_state");
  });

  it("sales reps and viewers reach no procurement surface", async () => {
    for (const who of ["sales", "viewer"]) {
      await as(who);
      await assert.rejects(pq.listSuppliers(), /procurement\.view/);
      await assert.rejects(pq.listReceivableOrders(), /procurement\.receive/);
      await assert.rejects(rq.listSettlements(), /reconciliation\.view/);
      denied(await procurement.receivePurchaseOrderAction({ purchaseOrderId: poId, idempotencyKey: key("rcv"), lines: [{ itemId, quantity: "1" }] }), "forbidden");
    }
  });
});

describe("reconciliation and risk", () => {
  const csvForm = (name: string, text: string, fields: Record<string, string>) => {
    const fd = new FormData();
    fd.set("file", new File([text], name, { type: "text/csv" }));
    for (const [k, v] of Object.entries(fields)) fd.set(k, v);
    return fd;
  };

  it("imports a settlement CSV, reviews it and exports it with an audit row", async () => {
    await as("ops");
    const fields = { channel: "amazon", settlementRef: `CSV-${RUN}`, periodStart: today, periodEnd: today, currency: "INR", actualPayout: "800", idempotencyKey: key("set") };
    const bad = await reconciliation.importSettlementCsvAction(csvForm("s.csv", "line_type,order_id,gross_amount,commission\nsale,A,=1+1,0\n", fields));
    assert.ok(!bad.ok && "rowErrors" in bad && bad.rowErrors[0].field === "gross_amount");
    const csv = "line_type,order_id,gross_amount,commission,expected_commission\nsale,NOT-OURS-1,1000,175,150\n";
    const res = ok<{ settlementId: string; expectedPayout: string; payoutVariance: string | null; flaggedCount: number; commissionVariance: string }>(
      (await reconciliation.importSettlementCsvAction(csvForm("s.csv", csv, fields))) as never
    );
    assert.deepEqual([res.expectedPayout, res.payoutVariance, res.commissionVariance, res.flaggedCount], ["825.0000", "-25.0000", "25.0000", 1]);
    denied(await reconciliation.importSettlementCsvAction(csvForm("s.csv", csv, { ...fields, idempotencyKey: key("set") })), "duplicate");
    const detail = await rq.getSettlement(res.settlementId);
    assert.deepEqual(detail?.lines.rows[0].flags.sort(), ["commission_mismatch", "order_not_found"]);
    denied(await reconciliation.reviewSettlementAction({ settlementId: res.settlementId, status: "reconciled", expectedUpdatedAt: detail!.updatedAt }), "invalid_input");
    ok(await reconciliation.reviewSettlementAction({ settlementId: res.settlementId, status: "disputed", note: "Commission above contract", expectedUpdatedAt: detail!.updatedAt }));

    const params = { params: Promise.resolve({ settlementId: res.settlementId }) };
    const file = await settlementExport.GET(new Request("http://localhost/"), params);
    assert.equal(file.status, 200);
    assert.match(await file.text(), /NOT-OURS-1,1000\.0000,175\.0000/);
    assert.equal(await auditCount("export.csv", res.settlementId), 1);
    await as("warehouse");
    assert.equal((await settlementExport.GET(new Request("http://localhost/"), params)).status, 403);
  });

  it("sandbox settlement and carrier bill simulators work, and dispute handling follows", async () => {
    await as("ops");
    const s = ok(await reconciliation.generateSandboxSettlementAction({
      channel: "flipkart", settlementRef: `SBX-${RUN}`, periodStart: "2026-01-01", periodEnd: today, idempotencyKey: key("sbx"),
    }));
    assert.ok(s.flaggedCount > 0 && Number(s.payoutVariance) < 0);

    const [ship] = await rows<{ id: string }>(
      `insert into public.shipments (tenant_id, awb, provider, status, route, sandbox, currency) values ($1, $2, 'sandbox', 'delivered', 'marketplace', true, 'INR') returning id`,
      [TENANT_ONE, `AWB${RUN}`]
    );
    await rows(
      `insert into public.freight_reconciliation (tenant_id, shipment_id, expected_amount, currency, quoted_weight_kg, cod_expected_amount, cod_remittance_status, status)
       values ($1, $2, 80, 'INR', 1, 500, 'pending', 'quoted')`,
      [TENANT_ONE, ship.id]
    );
    ok(await reconciliation.simulateCarrierBillsAction({ idempotencyKey: key("bill") }));
    const res = ok<{ updated: number; discrepancies: number }>((await reconciliation.importFreightCsvAction(csvForm("f.csv",
      `awb,billed_amount,billed_weight_kg,cod_remitted_amount\nAWB${RUN},130,1.5,450\n`, { idempotencyKey: key("fcsv") }))) as never);
    assert.deepEqual([res.updated, res.discrepancies], [1, 1]);
    const unknown = await reconciliation.importFreightCsvAction(csvForm("f.csv", "awb,billed_amount\nAWBNOPE1,1\n", { idempotencyKey: key("fcsv") }));
    assert.ok(!unknown.ok && "detail" in unknown && unknown.detail === "row_1", JSON.stringify(unknown));
    const find = async () => (await rq.getFreightReport({ q: `AWB${RUN}` })).page.rows[0];
    const row = await find();
    assert.deepEqual([row.status, row.variance, row.weightVarianceKg, row.codRemittanceStatus], ["open", "50.0000", "0.5000", "partial"]);
    ok(await reconciliation.reviewFreightAction({ reconciliationId: row.id, action: "dispute", note: "Box weighed 1 kg", expectedUpdatedAt: row.updatedAt }));
    ok(await reconciliation.reviewFreightAction({
      reconciliationId: row.id, action: "resolve", resolution: "credited", creditAmount: "50", expectedUpdatedAt: (await find()).updatedAt,
    }));
    assert.deepEqual([(await find()).status, (await find()).resolution], ["resolved", "credited"]);
  });

  it("risk settings are saved and a second scan raises nothing new", async () => {
    await as("ops");
    ok(await reconciliation.saveRiskSettingsAction({ enabled: true, deadStockDays: 60, overdueGraceDays: 0, weightVariancePct: 10, weightMinShipments: 1, syncFailureThreshold: 3 }));
    ok(await reconciliation.runRiskScanAction());
    assert.equal(ok(await reconciliation.runRiskScanAction()).raised, 0);
    assert.ok((await rq.getRiskSettings()).lastScanAt);
    await as("warehouse");
    denied(await reconciliation.runRiskScanAction(), "forbidden");
  });
});

describe("scheduled risk scan", () => {
  const call = (secret: string) =>
    workerRoute.POST(new Request("http://localhost/api/notifications/worker", { method: "POST", headers: { authorization: `Bearer ${secret}` } }));
  const lastScan = async () =>
    (await rows<{ fresh: boolean }>("select coalesce(last_scan_at > now() - interval '5 minutes', false) as fresh from public.risk_settings where tenant_id = $1", [TENANT_ONE]))[0]?.fresh;

  it("runs from the cron route through the sync worker login and needs the shared secret", async () => {
    await rows("update public.risk_settings set enabled = true, last_scan_at = now() - interval '21 hours' where tenant_id = $1", [TENANT_ONE]);
    assert.equal(await lastScan(), false);
    assert.equal((await call("x".repeat(64))).status, 401);
    assert.equal(await lastScan(), false);
    // Each run takes the 20 oldest workspaces; never-scanned ones go first.
    for (let i = 0; i < 25 && !(await lastScan()); i++) {
      assert.equal((await call(process.env.SYNC_WORKER_SECRET!)).status, 200);
    }
    assert.equal(await lastScan(), true);
  });
});

describe("super-admin control plane", () => {
  it("lists every plan tier for the picker, whatever plans the listed workspaces hold", async () => {
    await as("admin");
    const plans = await platform.listPlatformPlans();
    const expected = await rows<{ code: string }>("select code from public.plans");
    assert.deepEqual(plans.map((p) => p.code).sort(), expected.map((p) => p.code).sort());
    assert.ok(plans.every((p) => typeof p.name === "string" && typeof p.tierRank === "number" && typeof p.isInternal === "boolean"));
    await as("ops");
    await assert.rejects(platform.listPlatformPlans(), /forbidden/);
  });

  it("requeues a failed job once, with a reason, for platform staff only", async () => {
    await rows(
      "insert into public.channel_connections (tenant_id, channel, region, sandbox, status) values ($1, 'woocommerce', 'IN', true, 'sandbox') on conflict (tenant_id, channel, region, sandbox) do update set status = 'sandbox'",
      [SANDBOX]
    );
    const [conn] = await rows<{ id: string }>("select id from public.channel_connections where tenant_id = $1 and channel = 'woocommerce'", [SANDBOX]);
    await rows("delete from public.sync_jobs where channel_connection_id = $1", [conn.id]);
    const [job] = await rows<{ id: string }>(
      "insert into public.sync_jobs (tenant_id, channel_connection_id, job_type, status, attempts, idempotency_key, last_error_code) values ($1, $2, 'connection_test', 'dead', 6, $3, 'timeout') returning id",
      [SANDBOX, conn.id, key("job")]
    );
    const input = { kind: "sync_job" as const, id: job.id, reason: "carrier outage is over" };
    await as("ops");
    denied(await admin.adminRequeueJobAction(input), "forbidden");
    await as("admin");
    denied(await admin.adminRequeueJobAction({ ...input, reason: " " }), "invalid_input");
    assert.ok((await platform.listPlatformFailures({ kind: "sync_job", tenantId: SANDBOX })).rows.some((r) => r.id === job.id && r.retryable));
    assert.equal(ok(await admin.adminRequeueJobAction(input)).status, "queued");
    const [open] = await rows<{ n: string }>("select count(*) as n from public.sync_jobs where channel_connection_id = $1 and status = 'queued'", [conn.id]);
    assert.equal(open.n, "1");
    assert.equal((await admin.adminRequeueJobAction(input)).ok, false, "a second retry is refused");
    assert.equal(await auditCount("admin.job_requeued", job.id), 1);
    await rows("delete from public.sync_jobs where channel_connection_id = $1", [conn.id]);
  });

  it("refuses everyone who is not a platform admin and records it", async () => {
    const reason = "integration test attempt";
    for (const who of ["ops", "viewer"]) {
      await as(who);
      denied(await admin.adminChangePlanAction({ tenantId: SANDBOX, planCode: "starter", reason }), "forbidden");
      denied(await admin.adminSuspendTenantAction({ tenantId: SANDBOX, suspend: true, reason }), "forbidden");
      denied(await admin.startImpersonationAction(SANDBOX, reason), "forbidden");
      await assert.rejects(platform.getPlatformTenant(SANDBOX), /forbidden/);
    }
    assert.ok((await auditCount("auth.access_denied", "admin.impersonation.start")) >= 2);
    requestState.jar = new CookieJar();
    denied(await admin.adminChangePlanAction({ tenantId: SANDBOX, planCode: "starter", reason }), "session_invalid");
  });

  it("reads KPIs and the directory; applies a downgrade, quota, flag and suspension with a reason", async () => {
    await as("admin");
    const kpis = await platform.getPlatformKpis();
    assert.ok(kpis.tenants.total >= 2 && Array.isArray(kpis.revenue));
    assert.ok((await platform.listPlatformTenants({ q: "sandbox" })).rows.some((t) => t.id === SANDBOX));
    await platform.getPlatformUsage();
    await platform.listPlatformFailures({ kind: "webhook" });
    const before = await platform.getPlatformTenant(SANDBOX);
    assert.equal(before.canImpersonate, true);

    denied(await admin.adminChangePlanAction({ tenantId: SANDBOX, planCode: "starter", reason: " " }), "invalid_input");
    if (before.tenant.planCode !== "scale") ok(await admin.adminChangePlanAction({ tenantId: SANDBOX, planCode: "scale", reason: "test setup", allowOverLimit: true }));
    const change = ok(await admin.adminChangePlanAction({ tenantId: SANDBOX, planCode: "starter", reason: "customer asked to downgrade", allowOverLimit: true }));
    assert.deepEqual([change.oldPlan, change.newPlan, change.kind], ["scale", "starter", "downgrade"]);
    assert.equal(ok(await admin.adminSetQuotaOverrideAction({ tenantId: SANDBOX, metric: "skus", mode: "set", limit: 750, reason: "migration grace" })).limit, 750);
    ok(await admin.adminSetFeatureFlagAction({ tenantId: null, flagKey: "it8_flag", enabled: false, reason: "staged rollout" }));
    assert.ok((await platform.listPlatformFlags()).some((f) => f.key === "it8_flag" && f.platformValue === false));
    ok(await admin.adminSetFeatureFlagAction({ tenantId: null, flagKey: "it8_flag", enabled: null, reason: "rollout finished" }));
    ok(await admin.adminSuspendTenantAction({ tenantId: SANDBOX, suspend: true, reason: "unpaid invoices" }));
    denied(await admin.adminSuspendTenantAction({ tenantId: TENANT_ONE, suspend: true, reason: "must not work" }), "platform_target");
    ok(await admin.adminSuspendTenantAction({ tenantId: SANDBOX, suspend: false, reason: "invoice was paid" }));
    const logs = await platform.listPlatformAuditLogs({ tenantId: SANDBOX, actionPrefix: "admin." });
    assert.ok(logs.rows.every((l) => typeof l.metadata.reason === "string"));
    assert.ok(["admin.plan_changed", "admin.quota_override_set", "admin.tenant_suspended"].every((a) => logs.rows.some((l) => l.action === a)));
  });
});

describe("audited impersonation", () => {
  it("enters the customer's workspace, blocks what must stay blocked, stamps the audit trail and ends", async () => {
    await as("admin");
    const jar = requestState.jar;
    denied(await admin.startImpersonationAction(TENANT_ONE, "own workspace"), "platform_target");
    const started = ok(await admin.startImpersonationAction(SANDBOX, "ticket 4711: stock mismatch"));
    const cookie = jar.get(IMPERSONATION_COOKIE)?.value ?? "";
    const [stored] = await rows<{ session_hash: string }>("select session_hash from public.impersonation_sessions where id = $1", [started.sessionId]);
    assert.ok(cookie && !cookie.includes(stored.session_hash));

    const session = await getServerSessionContext();
    assert.equal(session.tenantId, SANDBOX);
    assert.equal(session.impersonation?.active, true);
    assert.equal(session.impersonation?.sessionId, started.sessionId);
    assert.ok(session.impersonation && !JSON.stringify(session.impersonation).includes(stored.session_hash));

    denied(await admin.startImpersonationAction(SANDBOX, "nested session"), "impersonation_active");
    denied(await admin.adminSuspendTenantAction({ tenantId: SANDBOX, suspend: true, reason: "while impersonating" }), "impersonation_active");
    assert.equal((await shell.switchWorkspaceAction({ tenantId: TENANT_ONE })).ok, false);

    const sku = `IMP-${RUN}`;
    ok(await catalog.createProductAction({ sku, name: "Created by support" } as never) as never);
    const [made] = await rows<{ tenant_id: string }>("select tenant_id from public.products where sku = $1", [sku]);
    assert.equal(made.tenant_id, SANDBOX, "the write lands in the impersonated workspace");
    const [log] = await rows<{ actor_type: string; impersonator_id: string | null; m: string }>(
      "select actor_type, impersonator_id, metadata::text as m from public.audit_logs where action = 'catalog.product_created' and tenant_id = $1 order by created_at desc limit 1", [SANDBOX]
    );
    assert.equal(log.actor_type, "impersonated_admin");
    assert.ok(log.impersonator_id && log.m.includes("impersonated_by"));

    ok(await admin.stopImpersonationAction());
    assert.equal(jar.get(IMPERSONATION_COOKIE), undefined);
    assert.equal(await auditCount("impersonation.started", started.sessionId), 1);
    assert.equal(await auditCount("impersonation.ended", started.sessionId), 1);
    assert.equal((await getServerSessionContext()).tenantId, TENANT_ONE);

    // A copied cookie is useless after the stop, and never falls back to another workspace.
    jar.set(IMPERSONATION_COOKIE, cookie);
    const replay = await getServerSessionContext();
    assert.deepEqual([replay.impersonationEnded, replay.tenantId], [true, null]);
    denied(await procurement.saveSupplierAction({ name: "x", currency: "INR" }), "impersonation_expired");
    const res = await endedRoute.GET();
    assert.deepEqual([res.status, res.headers.get("location"), jar.get(IMPERSONATION_COOKIE)], [303, "/dashboard", undefined]);
  });

  it("an expired session is refused by Postgres even inside an already resolved request", async () => {
    await as("admin");
    const started = ok(await admin.startImpersonationAction(SANDBOX, "expiry check"));
    const session = await getServerSessionContext();
    assert.ok(hasTenantSession(session));
    await owner`update public.impersonation_sessions set started_at = now() - interval '40 minutes', expires_at = now() - interval '1 minute' where id = ${started.sessionId}`;
    await assert.rejects(withSessionTenant(session, async () => "reached"), (err: { code?: string; cause?: { code?: string } }) => (err.code ?? err.cause?.code) === "OM083");
    assert.equal((await getServerSessionContext()).impersonationEnded, true);
    await endedRoute.GET();
    const [row] = await rows<{ end_reason: string }>("select end_reason from public.impersonation_sessions where id = $1", [started.sessionId]);
    assert.equal(row.end_reason, "expired");
  });

  it("another user's cookie means nothing", async () => {
    await as("admin");
    ok(await admin.startImpersonationAction(SANDBOX, "cookie theft check"));
    const stolen = requestState.jar.get(IMPERSONATION_COOKIE)!.value;
    await as("ops");
    requestState.jar.set(IMPERSONATION_COOKIE, stolen);
    const session = await getServerSessionContext();
    assert.deepEqual([session.tenantId, session.impersonation], [TENANT_ONE, null]);
    requestState.jar.delete(IMPERSONATION_COOKIE);
    await as("admin");
    ok(await admin.stopImpersonationAction());
  });
});
