/**
 * Integration: Phase 7 live alerts against the local stack with real Supabase sessions and real
 * `withTenant()` transactions (only Next's request plumbing is stubbed):
 *   - per-user read receipts (two members of one tenant) and surge-summary batch mark-read,
 *   - event emission + deduplication (order, low stock, quote accepted, margin approval, CRM follow-up),
 *   - surge batching, Quiet Hours deferral and metered WhatsApp quota exhaustion,
 *   - signed marketplace webhooks (valid / invalid), the Amazon relay route, SSRF rejection,
 *   - role-scoped visibility (warehouse money-stripped, sales rep assigned-only, viewer / warehouse
 *     refused on the manager surfaces) and the SSE route's auth + per-user stream cap.
 * Mutates Tenant #1 (local only; `npm run test:db` resets) and restores the settings it touches.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it, mock } from "node:test";

import postgres from "postgres";

import { CookieJar, RedirectSignal, requestState, signInJar } from "./helpers.mts";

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

const { withVerifiedTenant, getClient } = await import("@/lib/db/pool");
const { closeAnonymousPools } = await import("@/lib/db");
const { getServerSessionContext } = await import("@/lib/auth/server");
const { can } = await import("@/lib/auth/rbac");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const inventory = await import("@/app/(dashboard)/inventory/actions");
const orders = await import("@/app/(dashboard)/orders/actions");
const crm = await import("@/app/(dashboard)/crm/actions");
const quotes = await import("@/app/(dashboard)/quotations/actions");
const integrations = await import("@/app/(dashboard)/integrations/actions");
const shellActions = await import("@/app/(dashboard)/actions");
const notify = await import("@/app/(dashboard)/settings/notifications/actions");
const nq = await import("@/lib/notifications/queries");
const catalogQueries = await import("@/lib/catalog/queries");
const marketplace = await import("@/lib/marketplace/queries");
const { runNotificationWorker } = await import("@/lib/notifications/worker");
const { signBase64Hmac } = await import("@/lib/notifications/marketplace-events");
const streamRoute = await import("@/app/api/notifications/stream/route");
const flipkartRoute = await import("@/app/api/webhooks/marketplace/[channel]/[connectionId]/route");
const amazonRoute = await import("@/app/api/webhooks/amazon/order-change/route");
const workerRoute = await import("@/app/api/notifications/worker/route");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

const admin = postgres(process.env.MIGRATION_DATABASE_URL!, { max: 1, prepare: false, onnotice: () => {} });
let creds: Map<string, { email: string; password: string }>;
const jars = new Map<string, CookieJar>();
const userIds = new Map<string, string>();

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

async function inTenant<T>(fn: Parameters<typeof withVerifiedTenant<T>>[2]): Promise<T> {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, TENANT_ONE, fn);
}

const RUN = Date.now().toString(36).toUpperCase();
const key = (label: string) => `it7-${label}-${randomUUID()}`;
const COST = "211.83";
const STARTED_AT = new Date();

function ok<T>(res: { ok: true; data: T } | { ok: false; error: string }): T {
  assert.equal(res.ok, true, JSON.stringify(res));
  return (res as { ok: true; data: T }).data;
}
function denied(res: { ok: boolean; error?: string }, error: string): void {
  assert.equal(res.ok, false, "expected a refusal");
  assert.equal(res.error, error);
}

/** Owner-level read of the raw table (bypasses RLS) for what the tests must prove happened. */
async function rows<T extends Record<string, unknown>>(query: string, params: unknown[] = []): Promise<T[]> {
  return (await admin.unsafe(query, params as never[])) as unknown as T[];
}

const feed = async (who: string, opts: Parameters<typeof nq.getNotificationFeed>[0] = { limit: 50 }) => {
  await as(who);
  return nq.getNotificationFeed(opts);
};

/** Serial connects: the Docker port proxy on Windows drops simultaneous cold connects. */
async function warmPool(): Promise<void> {
  const held: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    held.push(getClient()`select pg_sleep(1.5)`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await Promise.all(held);
}

async function setSettings(patch: { surge?: boolean; quiet?: boolean }): Promise<void> {
  await as("admin");
  const cur = (await nq.getAlertAdminView()).settings;
  ok(await notify.updateAlertSettingsAction({
    quietHoursEnabled: patch.quiet ?? false, quietStart: patch.quiet ? "00:00" : null, quietEnd: patch.quiet ? "23:59" : null, quietAllowCritical: !patch.quiet,
    surgeEnabled: patch.surge ?? false, surgeThreshold: 5, surgeWindowSeconds: 300, expectedUpdatedAt: cur.updatedAt,
  }));
  touched.settings = true;
}

let wh: string;
let product: { id: string; sku: string };
const touched = { settings: false, plan: null as null | { id: string; is_internal: boolean; credits: number | null } };

describe("phase 7 live alerts (real sessions, real DB)", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    for (const r of await rows<{ id: string; email: string }>(`select id, email from public.users where email like '%@founder.test'`)) {
      for (const [k, c] of creds) if (c.email === r.email) userIds.set(k, r.id);
    }
    await admin`update public.tenants set sandbox_mode = true where id = ${TENANT_ONE}`;
    // A freshly seeded database still has an open 5-minute surge window from the seed data; close
    // it so the first alerts below are individual, then batch explicitly in the surge test.
    await admin`update public.notifications set batch_window_end = now() - interval '1 second' where tenant_id = ${TENANT_ONE} and is_batch and batch_window_end > now()`;
    await as("admin");
    const initial = (await nq.getAlertAdminView()).settings;
    ok(await notify.updateAlertSettingsAction({
      quietHoursEnabled: false, quietStart: null, quietEnd: null, quietAllowCritical: true,
      surgeEnabled: false, surgeThreshold: 5, surgeWindowSeconds: 300, expectedUpdatedAt: initial.updatedAt,
    }));
    touched.settings = true;
    wh = (await catalogQueries.listWarehouses())[0]!.id;
    const sku = `N7-${RUN}`;
    product = {
      sku,
      id: ok(
        await catalog.createProductAction({ sku, name: "Alert Tee", brand: "Acme", hsnSac: "6109", sellingPrice: "399", mrp: "499", costPrice: COST, reorderPoint: 20 })
      ).productId,
    };
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: product.id, bucket: "available", movementType: "receipt", quantityDelta: "500", idempotencyKey: key("stk") }));
    await warmPool();
  });

  after(async () => {
    // Restore what the suite changed so later suites and local use see the seeded defaults.
    await admin`update public.tenants set sandbox_mode = false where id = ${TENANT_ONE}`;
    if (touched.plan) {
      await admin`update public.plans set is_internal = ${touched.plan.is_internal}, whatsapp_credits_monthly = ${touched.plan.credits} where id = ${touched.plan.id}`;
    }
    if (touched.settings) {
      await admin`update public.notification_settings set quiet_hours_enabled = false, quiet_start = null, quiet_end = null, surge_enabled = true where tenant_id = ${TENANT_ONE}`;
    }
    await admin.end({ timeout: 5 });
    await closeAnonymousPools();
    await getClient().end({ timeout: 5 });
  });

  it("read receipts are per user: one member reading never clears another's unread", async () => {
    await as("admin");
    ok(await notify.simulateNotificationAction({ scenario: "order_drop", channel: "amazon" }));
    const adminFeed = await feed("admin");
    const opsFeed = await feed("ops");
    const mine = adminFeed.items.find((n) => n.eventType === "order.created" && !n.read);
    assert.ok(mine, "admin sees the new order alert");
    assert.ok(opsFeed.items.some((n) => n.id === mine.id && !n.read), "ops sees the same alert unread");

    await as("admin");
    ok(await shellActions.markNotificationsReadAction({ ids: [mine.id] }));
    const adminAfter = await feed("admin");
    const opsAfter = await feed("ops");
    assert.equal(adminAfter.items.find((n) => n.id === mine.id)?.read, true);
    assert.equal(adminAfter.unreadCount, adminFeed.unreadCount - 1);
    assert.equal(opsAfter.items.find((n) => n.id === mine.id)?.read, false, "ops still unread");
    assert.equal(opsAfter.unreadCount, opsFeed.unreadCount, "ops unread count unchanged by admin's read");

    // upToSeq: only what the client has rendered is marked; a newer alert stays unread.
    await as("ops");
    ok(await shellActions.markNotificationsReadAction({ upToSeq: opsAfter.latestSeq }));
    assert.equal((await nq.getNotificationFeed({ limit: 50 })).unreadCount, 0);
    await as("admin");
    ok(await notify.simulateNotificationAction({ scenario: "order_drop", channel: "flipkart" }));
    const newer = await feed("ops");
    assert.ok(newer.unreadCount >= 1, "alerts after the cursor stay unread");
  });

  it("order.created alert is raised once per order and deduplicated", async () => {
    await as("admin");
    const input = {
      channel: "manual" as const, warehouseId: wh, b2bAccountId: null,
      customer: { name: "Walk In", phone: null, email: null, taxId: null },
      billingAddress: {}, shippingAddress: {}, slaDueAt: null, taxProfileId: null, placeOfSupply: "27", notes: null, confirm: true,
      lines: [{ productId: product.id, quantity: "2", description: null, hsnSac: null, taxCode: null }],
      idempotencyKey: key("ord"),
    };
    const first = ok(await orders.createOrderAction(input));
    const replay = ok(await orders.createOrderAction(input));
    assert.equal(replay.orderId, first.orderId, "idempotent create returns the same order");
    const hits = await rows<{ n: string }>(`select count(*)::text n from public.notifications where dedupe_key = $1`, [`order.created:${first.orderId}`]);
    assert.equal(hits[0]!.n, "1");
    const items = (await nq.getNotificationFeed({ limit: 50 })).items;
    const alert = items.find((n) => n.entityId === first.orderId);
    assert.ok(alert);
    assert.equal(alert.deepLink, `/orders?orderId=${first.orderId}`);
    assert.equal(alert.payload.currency !== undefined && alert.payload.amount !== undefined, true, "manager sees the order value");
  });

  it("inventory.low_stock raises one alert per open stock_alerts row", async () => {
    await as("admin");
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: product.id, bucket: "available", movementType: "adjustment", reason: "alert test", quantityDelta: "-485", idempotencyKey: key("low") }));
    ok(await inventory.adjustStockAction({ warehouseId: wh, productId: product.id, bucket: "available", movementType: "adjustment", reason: "alert test", quantityDelta: "-2", idempotencyKey: key("low2") }));
    const hits = await rows<{ n: string; severity: string }>(
      `select count(*)::text n, max(severity) severity from public.notifications where event_type = 'inventory.low_stock' and entity_id = $1`, [product.id]);
    assert.equal(hits[0]!.n, "1", "a second drop inside the same open alert does not re-alert");
    const alert = (await nq.getNotificationFeed({ limit: 50 })).items.find((n) => n.entityId === product.id);
    assert.ok(alert);
    assert.equal(alert.payload.sku, product.sku);
    await as("warehouse");
    assert.ok((await nq.getNotificationFeed({ limit: 50 })).items.some((n) => n.entityId === product.id), "warehouse staff receive stock alerts");
  });

  it("quote.accepted and quote.margin_approval_needed alert the right members once", async () => {
    await as("admin");
    const line = (unitPrice?: string) => ({ productId: product.id, quantity: "10", ...(unitPrice ? { unitPrice } : {}), description: null, hsnSac: null, taxCode: null });
    const draft = (assignedUserId: string | null, lines: unknown, leadId: string | null = null) => ({
      dealId: null, leadId, contactId: null, b2bAccountId: null, priceListId: null, warehouseId: wh, assignedUserId, taxProfileId: null,
      placeOfSupply: "27", buyer: { name: "Buyer Co", phone: null, email: null, taxId: null }, billingAddress: {}, shippingAddress: {},
      expiresAt: null, internalNotes: "INTERNAL-ONLY walk-away", buyerNotes: null, lines, idempotencyKey: key("q"),
    });
    const saved = ok(await quotes.saveQuotationAction(draft(null, [line()]) as never));
    const d = await (await import("@/lib/crm/queries")).getQuotation(saved.quotationId);
    assert.ok(d);
    ok(await quotes.sendQuotationAction({ quotationId: saved.quotationId, expectedUpdatedAt: d.updatedAt, expiresAt: null }));
    ok(await quotes.simulateBuyerResponseAction({ quotationId: saved.quotationId, action: "accept", message: null }));
    const accepted = await rows<{ n: string }>(`select count(*)::text n from public.notifications where event_type = 'quote.accepted' and entity_id = $1`, [saved.quotationId]);
    assert.equal(accepted[0]!.n, "1");

    // A rep's below-floor quote asks managers for approval; the margin itself never appears.
    await as("sales");
    const lead = ok(await crm.saveLeadAction({ title: `Alert lead ${RUN}` })).id;
    const below = ok(await quotes.saveQuotationAction(draft(userIds.get("sales") ?? null, [line("240")], lead) as never));
    assert.equal(below.requiresMarginApproval, true);
    const crmQ = await import("@/lib/crm/queries");
    const bd = await crmQ.getQuotation(below.quotationId);
    assert.ok(bd);
    ok(await quotes.transitionQuotationAction({ quotationId: below.quotationId, expectedUpdatedAt: bd.updatedAt, action: "submit_margin", note: null }));
    const approval = await rows<{ n: string; payload: unknown }>(
      `select count(*)::text n, max(payload::text) payload from public.notifications where event_type = 'quote.margin_approval_needed' and entity_id = $1`, [below.quotationId]);
    assert.equal(approval[0]!.n, "1");
    assert.ok(!/margin|cost/i.test(String(approval[0]!.payload)), "the alert carries no margin or cost");
    assert.ok(!(await nq.getNotificationFeed({ limit: 50 })).items.some((n) => n.eventType === "quote.margin_approval_needed"), "the rep is not told about approvals");
    await as("ops");
    assert.ok((await nq.getNotificationFeed({ limit: 50 })).items.some((n) => n.entityId === below.quotationId), "managers are");
  });

  it("crm.followup_due is raised by the scheduled scan once, for the owner only", async () => {
    await as("sales");
    const leadId = ok(await crm.saveLeadAction({ title: `Follow-up lead ${RUN}` })).id;
    const activityId = ok(await crm.saveActivityAction({ activityType: "task", subject: `Call ${RUN}`, leadId, dueAt: new Date(Date.now() + 86_400_000).toISOString() })).id;
    await admin`update public.crm_activities set due_at = now() - interval '1 hour' where id = ${activityId}`;
    const first = await runNotificationWorker({ tenantId: null, sandboxOnly: false, scanDue: true, limit: 1 });
    const second = await runNotificationWorker({ tenantId: null, sandboxOnly: false, scanDue: true, limit: 1 });
    assert.ok(first.dueRaised >= 1);
    const hits = await rows<{ n: string }>(`select count(*)::text n from public.notifications where dedupe_key like $1`, [`crm.followup_due:${activityId}:%`]);
    assert.equal(hits[0]!.n, "1", `second scan (${second.dueRaised}) does not repeat it`);
    assert.ok((await nq.getNotificationFeed({ limit: 50 })).items.some((n) => n.eventType === "crm.followup_due" && n.entityId === activityId));
    await as("warehouse");
    assert.ok(!(await nq.getNotificationFeed({ limit: 50 })).items.some((n) => n.entityId === activityId));
  });

  it("surge: more than 5 orders collapse into one summary, and reading it reads its members", async () => {
    await setSettings({ surge: true });
    const burstStart = (await rows<{ t: Date }>(`select clock_timestamp() as t`))[0]!.t;
    const before = (await nq.getNotificationFeed({ limit: 50 })).latestSeq;
    ok(await notify.simulateNotificationAction({ scenario: "order_burst", channel: "flipkart", count: 8 }));
    const batches = await rows<{ id: string; batch_count: number }>(
      `select id, batch_count from public.notifications where is_batch and event_type = 'order.created' and created_at >= $1 order by created_at`, [STARTED_AT]);
    assert.equal(batches.length, 1, "exactly one summary for the burst");
    assert.ok(batches[0]!.batch_count >= 6);
    const members = await rows<{ id: string }>(`select id from public.notifications where batch_of = $1`, [batches[0]!.id]);
    const fresh = await rows<{ id: string }>(`select id from public.notifications where batch_of = $1 and created_at >= $2`, [batches[0]!.id, burstStart]);
    assert.equal(fresh.length, 8, "all eight burst alerts joined the summary");
    assert.ok(members.length >= 6);

    const after = await nq.getNotificationFeed({ limit: 50 });
    const summary = after.items.find((n) => n.id === batches[0]!.id);
    assert.ok(summary?.isBatch && !summary.read);
    assert.ok(!after.items.some((n) => n.id === members[0]!.id), "members are hidden behind the summary");
    assert.ok(after.latestSeq > before);

    ok(await shellActions.markNotificationsReadAction({ ids: [summary.id] }));
    const reads = await rows<{ n: string }>(
      `select count(*)::text n from public.notification_reads where user_id = $1 and notification_id = any($2::uuid[])`, [userIds.get("admin"), members.map((m) => m.id)]);
    assert.equal(Number(reads[0]!.n), members.length, "marking the summary read marks its members");
    const others = await rows<{ n: string }>(
      `select count(*)::text n from public.notification_reads where user_id = $1 and notification_id = any($2::uuid[])`, [userIds.get("ops"), fresh.map((m) => m.id)]);
    assert.equal(others[0]!.n, "0", "another member's receipts are untouched");
    // Reading the summary closes it, so later orders show as unread instead of hiding behind it.
    const closed = await rows<{ open: boolean }>(`select batch_window_end > now() as open from public.notifications where id = $1`, [summary.id]);
    assert.equal(closed[0]!.open, false);
    // Delivery Logs: the summary's external send is queued for its window end (surge_window).
  });

  it("Quiet Hours defer external sends; metered WhatsApp stops at the plan allowance", async () => {
    await as("admin");
    const view = await nq.getAlertAdminView();
    const settings = view.settings;
    const have = (c: string) => view.channels.find((x) => x.channel === c);
    const slack = have("slack") ?? ok(await notify.saveNotificationChannelAction({ channel: "slack", provider: "slack_webhook", mode: "sandbox", displayName: "IT Slack", target: {} }));
    const wa = have("whatsapp") ?? ok(await notify.saveNotificationChannelAction({ channel: "whatsapp", provider: "whatsapp_cloud", mode: "sandbox", displayName: "IT WhatsApp", target: { phone_number_id: "123456789012345", template_name: "order_alert" } }));
    assert.ok(slack && wa);
    const rule = (await nq.getAlertAdminView()).rules.find((r) => r.eventType === "inventory.low_stock");
    ok(await notify.saveAlertRuleAction({
      eventType: "inventory.low_stock", enabled: true, inApp: true, channels: ["slack", "whatsapp"], audienceRoles: [], bypassQuietHours: false, expectedUpdatedAt: rule?.updatedAt,
    }));
    ok(await notify.updateMyNotificationPreferencesAction({ mutedChannels: {}, chimeEnabled: true, toastEnabled: true, phoneE164: "+919876543210", expectedUpdatedAt: (await nq.getMyNotificationPreferences()).updatedAt }));
    assert.ok(settings);
    await setSettings({ quiet: true });
    const quietFrom = (await rows<{ t: Date }>(`select clock_timestamp() as t`))[0]!.t;
    ok(await notify.simulateNotificationAction({ scenario: "low_stock", channel: "amazon" }));
    const quietTo = (await rows<{ t: Date }>(`select clock_timestamp() as t`))[0]!.t;
    const deferred = await rows<{ channel: string; deferred_reason: string | null; run_after: Date }>(
      `select o.channel, o.deferred_reason, o.run_after from public.notification_outbox o
         join public.notifications n on n.id = o.notification_id
        where n.event_type = 'inventory.low_stock' and n.created_at between $1 and $2`, [quietFrom, quietTo]);
    assert.ok(deferred.length >= 1 && deferred.every((o) => o.deferred_reason === "quiet_hours" && o.run_after.getTime() > Date.now()), JSON.stringify(deferred));

    // Quiet Hours off + a non-internal plan with no allowance: the WhatsApp send is refused, Slack still goes out.
    await setSettings({});
    const plan = await rows<{ id: string; is_internal: boolean; whatsapp_credits_monthly: number | null }>(
      `select p.id, p.is_internal, p.whatsapp_credits_monthly from public.plans p join public.subscriptions s on s.plan_id = p.id
        where s.tenant_id = $1 order by s.created_at desc limit 1`, [TENANT_ONE]);
    touched.plan = { id: plan[0]!.id, is_internal: plan[0]!.is_internal, credits: plan[0]!.whatsapp_credits_monthly };
    await admin`update public.plans set is_internal = false, whatsapp_credits_monthly = 0 where id = ${plan[0]!.id}`;
    ok(await notify.simulateNotificationAction({ scenario: "low_stock", channel: "amazon" }));
    for (let i = 0; i < 6; i++) {
      if ((await runNotificationWorker({ tenantId: TENANT_ONE, sandboxOnly: true, limit: 25 })).claimed === 0) break;
    }
    const logs = await rows<{ channel: string; status: string; error_code: string | null }>(
      `select channel, status, error_code from public.notification_delivery_logs where tenant_id = $1 and created_at >= $2`, [TENANT_ONE, STARTED_AT]);
    assert.ok(logs.some((l) => l.channel === "whatsapp" && l.status === "quota_exceeded" && l.error_code === "messaging_quota_exhausted"), JSON.stringify(logs));
    assert.ok(logs.some((l) => l.channel === "slack" && l.status === "sent_sandbox"), `free channels are unaffected by the allowance: ${JSON.stringify(logs)}`);
    const quota = await nq.getMeteredMessagingQuota();
    assert.equal(quota?.limit, 0);
    assert.equal(typeof quota?.used, "number");
    await as("warehouse");
    assert.equal(await nq.getMeteredMessagingQuota(), null, "non-managers never read the quota");
    await admin`update public.plans set is_internal = ${plan[0]!.is_internal}, whatsapp_credits_monthly = ${plan[0]!.whatsapp_credits_monthly} where id = ${plan[0]!.id}`;
    touched.plan = null;
  });

  it("removing a channel works after it has delivery history; a spaced order id never aborts the write", async () => {
    await as("admin");
    for (const channel of (await nq.getAlertAdminView()).channels.filter((c) => c.channel === "slack" || c.channel === "whatsapp")) {
      ok(await notify.removeNotificationChannelAction({ configId: channel.id, expectedUpdatedAt: channel.updatedAt }));
    }
    const ref = `WC ${RUN} 100%`;
    await admin`insert into public.notifications (tenant_id, event_type, title, dedupe_key, source_channel, external_order_id, audience_roles)
                values (${TENANT_ONE}, 'order.created', 'Spaced order', 'it:space', 'woocommerce', ${ref}, array['tenant_admin']::text[])`;
    const hit = await rows<{ dedupe_key: string }>(`select dedupe_key from public.notifications where external_order_id = $1`, [ref]);
    assert.equal(hit[0]!.dedupe_key, `order.created:woocommerce:WC%20${RUN}%20100%25`);
  });

  it("signed Flipkart webhooks raise one alert; bad signatures are refused with a coalesced audit row", async () => {
    await as("admin");
    const connectionId =
      (await marketplace.listChannelConnections()).find((c) => c.connectorId === "flipkart" && c.mode === "sandbox")?.id ??
      ok(await integrations.createChannelConnectionAction({ connectorId: "flipkart", region: "IN", mode: "sandbox", bufferStock: 0, stockWarehouseIds: [wh] })).connectionId;
    const rotated = ok(await notify.rotateMarketplaceWebhookSecretAction({ connectionId }));
    assert.ok(rotated.secret && rotated.secret.length >= 32, "the secret is returned exactly once");
    assert.ok(rotated.webhookPath.includes(connectionId));
    const secret = rotated.secret!;

    const orderId = `OD${RUN}${Math.floor(Math.random() * 1e6)}`.slice(0, 40);
    const eventId = `evt-${RUN}-${randomUUID().slice(0, 8)}`;
    const body = JSON.stringify({ eventType: "shipment_created", eventId, attributes: { orderId } });
    const post = (raw: string, signature: string | null, id = connectionId) =>
      flipkartRoute.POST(
        new Request(`http://localhost/api/webhooks/marketplace/flipkart/${id}`, {
          method: "POST", body: raw, headers: { "content-type": "application/json", ...(signature ? { "x-flipkart-signature": signature } : {}) },
        }),
        { params: Promise.resolve({ channel: "flipkart", connectionId: id }) }
      );

    const okRes = await post(body, signBase64Hmac(secret, body));
    assert.equal(okRes.status, 200, await okRes.clone().text());
    const hit = await rows<{ n: string }>(`select count(*)::text n from public.notifications where event_type = 'order.created' and external_order_id = $1`, [orderId]);
    assert.equal(hit[0]!.n, "1");
    const replay = await post(body, signBase64Hmac(secret, body));
    assert.equal(replay.status, 200);
    const again = await rows<{ n: string }>(`select count(*)::text n from public.notifications where event_type = 'order.created' and external_order_id = $1`, [orderId]);
    assert.equal(again[0]!.n, "1", "a replayed delivery is a duplicate");

    const auditBefore = await rows<{ n: string }>(`select count(*)::text n from public.audit_logs where action = 'webhook.received' and status = 'denied' and entity_id = $1`, [connectionId]);
    const forged = await post(body, signBase64Hmac("x".repeat(40), body));
    assert.equal(forged.status, 401);
    assert.equal((await post(body, null)).status, 401);
    assert.equal((await post(body, signBase64Hmac(secret, body), randomUUID())).status, 401, "unknown connection looks identical");
    assert.equal((await post(body, signBase64Hmac(secret, body + " "))).status, 401, "a tampered body fails");
    const auditAfter = await rows<{ n: string }>(`select count(*)::text n from public.audit_logs where action = 'webhook.received' and status = 'denied' and entity_id = $1`, [connectionId]);
    assert.equal(Number(auditAfter[0]!.n) - Number(auditBefore[0]!.n), 1, "repeated refusals coalesce into one audit row");
    assert.ok(!JSON.stringify(await rows(`select metadata from public.audit_logs where action = 'webhook.received' and entity_id = $1`, [connectionId])).includes(secret));

    // Warehouse staff may not rotate it.
    await as("warehouse");
    denied(await notify.rotateMarketplaceWebhookSecretAction({ connectionId }), "forbidden");
  });

  it("Amazon relay route fails closed without its secret and answers per message", async () => {
    const original = process.env.MARKETPLACE_RELAY_SECRET;
    const relay = (auth: string | null, body: unknown = { messages: [{ messageId: "m1", body: "{}" }] }) =>
      amazonRoute.POST(new Request("http://localhost/api/webhooks/amazon/order-change", {
        method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
      }));
    try {
      delete process.env.MARKETPLACE_RELAY_SECRET;
      assert.equal((await relay("Bearer anything")).status, 503, "no secret configured -> closed");
      process.env.MARKETPLACE_RELAY_SECRET = "r".repeat(40);
      assert.equal((await relay(null)).status, 401);
      assert.equal((await relay(`Bearer ${"s".repeat(40)}`)).status, 401);
      const res = await relay(`Bearer ${"r".repeat(40)}`);
      assert.equal(res.status, 200);
      const json = (await res.json()) as { results?: { status: string }[] };
      assert.ok(JSON.stringify(json).includes("invalid"), "a malformed notification is reported, not ingested");
    } finally {
      if (original === undefined) delete process.env.MARKETPLACE_RELAY_SECRET;
      else process.env.MARKETPLACE_RELAY_SECRET = original;
    }
  });

  it("the worker route needs the bearer secret (no cookie session is involved)", async () => {
    const original = process.env.SYNC_WORKER_SECRET;
    const call = (auth: string | null) =>
      workerRoute.POST(new Request("http://localhost/api/notifications/worker", { method: "POST", body: "{}", headers: auth ? { authorization: auth } : {} }));
    try {
      assert.equal((await call(null)).status, 401);
      assert.equal((await call("Bearer nope")).status, 401);
      delete process.env.SYNC_WORKER_SECRET;
      assert.equal((await call(`Bearer ${original}`)).status, 401, "unset secret fails closed with the same answer as a wrong one");
    } finally {
      if (original !== undefined) process.env.SYNC_WORKER_SECRET = original;
    }
  });

  it("SSRF: unsafe channel targets are refused on save; stored secrets stay unreadable", async () => {
    await as("admin");
    for (const url of [
      "http://hooks.slack.com/services/T000/B000/XXXXXXXX",
      "https://localhost/services/T000/B000/XXXXXXXX",
      "https://127.0.0.1/services/T000/B000/XXXXXXXX",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.5/services/T000/B000/XXXXXXXX",
      "https://192.168.1.10/services/T000/B000/XXXXXXXX",
      "https://hooks.slack.com@evil.example/services/T000/B000/XXXXXXXX",
      "https://evil.example/services/T000/B000/XXXXXXXX",
    ]) {
      const res = await notify.saveNotificationChannelAction({ channel: "slack", provider: "slack_webhook", mode: "live", displayName: "Bad", target: {}, secrets: { webhook_url: url } });
      assert.equal(res.ok, false, url);
      assert.equal((res as { error: string }).error, "invalid_input", url);
    }
    await assert.rejects(
      inTenant((tx) => tx.execute(`select credentials_ciphertext from public.notification_channel_configs limit 1` as never)),
      (err: unknown) => (err as { code?: string }).code === "42501" || /permission denied/i.test(String(err))
    );
  });

  it("role-scoped alerts: warehouse sees no money, viewer / warehouse / rep are refused the manager surfaces", async () => {
    await setSettings({});
    ok(await notify.simulateNotificationAction({ scenario: "order_drop", channel: "amazon" }));
    const managerItem = (await nq.getNotificationFeed({ limit: 50 })).items.find((n) => n.eventType === "order.created" && !n.isBatch && n.payload.amount !== undefined);
    assert.ok(managerItem, "a manager sees the amount");

    await as("warehouse");
    const wfeed = (await nq.getNotificationFeed({ limit: 50 })).items;
    assert.ok(wfeed.length > 0);
    const text = JSON.stringify(wfeed);
    assert.ok(!/"amount"|"currency"|"totals"/.test(text), "warehouse alerts carry no amounts");

    await as("sales");
    const repFeed = (await nq.getNotificationFeed({ limit: 50 })).items;
    assert.ok(repFeed.length > 0, "the rep still sees their own follow-up");
    assert.ok(
      repFeed.every((n) => ["quote.accepted", "quote.revision_requested", "crm.followup_due"].includes(n.eventType)),
      `a rep only sees assigned CRM / quote alerts: ${repFeed.map((n) => n.eventType).join(",")}`
    );
    assert.ok(!wfeed.some((n) => n.eventType.startsWith("quote.") || n.eventType.startsWith("crm.")), "warehouse sees no CRM / quote alerts");

    for (const who of ["warehouse", "sales", "viewer"]) {
      await as(who);
      assert.equal(can((await getServerSessionContext()).role, "alerts.manage"), false, `${who} cannot manage alerts`);
      denied(await notify.saveAlertRuleAction({ eventType: "order.created", enabled: true, inApp: true, channels: [], audienceRoles: [], bypassQuietHours: false }), "forbidden");
      denied(await notify.updateAlertSettingsAction({ quietHoursEnabled: false, quietStart: null, quietEnd: null, quietAllowCritical: true, surgeEnabled: true, surgeThreshold: 5, surgeWindowSeconds: 300 }), "forbidden");
      denied(await notify.simulateNotificationAction({ scenario: "order_drop", channel: "amazon" }), "forbidden");
      assert.equal((await nq.getAlertAdminView()).rules.length, 0, `${who} reads no rules (RLS)`);
      assert.deepEqual(await nq.getDeliveryLogs(), [], `${who} reads no delivery logs (RLS)`);
      assert.equal(await nq.getMeteredMessagingQuota(), null);
    }
    await as("viewer");
    assert.ok((await nq.getNotificationFeed({ limit: 50 })).items.length >= 0, "viewers still read their own feed");
    assert.ok(can("viewer", "alerts.view"));
    await as("ops");
    assert.ok((await nq.getDeliveryLogs()).length >= 0);
  });

  it("GET /api/notifications/stream: 401 without a session, ready frame with one, 4-stream cap", async () => {
    requestState.jar = new CookieJar();
    const anon = await streamRoute.GET(new Request("http://localhost/api/notifications/stream"));
    assert.equal(anon.status, 401, "never a redirect to /sign-in");
    assert.equal(anon.headers.get("location"), null);

    await as("ops");
    const controllers: AbortController[] = [];
    const open = async () => {
      const c = new AbortController();
      controllers.push(c);
      return streamRoute.GET(new Request("http://localhost/api/notifications/stream?after=0", { signal: c.signal }));
    };
    try {
      const first = await open();
      assert.equal(first.status, 200);
      assert.match(first.headers.get("content-type") ?? "", /text\/event-stream/);
      const reader = first.body!.getReader();
      const chunk = new TextDecoder().decode((await reader.read()).value);
      assert.match(chunk, /event: ready/);
      assert.match(chunk, /"latestSeq":\d+/);
      reader.releaseLock();
      // Parallel requests must not all read the same count: only three more are admitted.
      const burst = await Promise.all([open(), open(), open(), open(), open(), open()]);
      assert.equal(burst.filter((r) => r.status === 200).length, 3);
      const capped = await open();
      assert.equal(capped.status, 429, "a fifth stream for the same member is refused");
      assert.equal(capped.headers.get("retry-after"), "30");
    } finally {
      for (const c of controllers) c.abort();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const reopened = await open();
    assert.equal(reopened.status, 200, "aborting releases the slots");
    controllers.at(-1)!.abort();

    await as("warehouse");
    const w = await open();
    assert.equal(w.status, 200, "alerts.view members may stream");
    controllers.at(-1)!.abort();
  });
});
