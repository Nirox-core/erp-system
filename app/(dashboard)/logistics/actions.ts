"use server";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { COURIERS, isCourierProvider } from "@/adapters/courier/registry";
import type { CourierProfile } from "@/adapters/courier/types";
import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { assertFresh, invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { toRpcBatches } from "@/lib/catalog/schemas";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionFailure, ActionResult, ActionResultWith } from "@/lib/db/errors";
import { logisticsFailure } from "@/lib/logistics/action-helpers";
import { createWebhookSecret, sealCourierCredentials } from "@/lib/logistics/credentials";
import type { BulkDispatchResult, RateShopResult, ShipmentCreated, ShipmentStatus } from "@/lib/logistics/dto";
import { renderManifest } from "@/lib/logistics/label";
import { loadManifestDocument } from "@/lib/logistics/queries";
import { loadShippingContext, selectService, shopRates, toShipBoxes, type ShipBox, type ShippingContext } from "@/lib/logistics/rate-shop";
import {
  bulkDispatchSchema,
  courierCreateSchema,
  courierRefSchema,
  courierRotateSchema,
  courierTestSchema,
  courierUpdateSchema,
  manifestCreateSchema,
  manifestHandoverSchema,
  ndrActionSchema,
  orderShippingModeSchema,
  parseCourierCredentials,
  pickupScheduleSchema,
  rateShopSchema,
  rtoReceiveSchema,
  shipmentCancelSchema,
  shipmentCreateSchema,
  shipmentEventSchema,
  shipmentSyncSchema,
  shippingRuleDeleteSchema,
  shippingRuleSaveSchema,
  trackingLinkRevokeSchema,
} from "@/lib/logistics/schemas";
import { uploadShippingDocument } from "@/lib/supabase/storage";
import { runCourierWorker, type CourierRunSummary } from "@/lib/sync/courier-worker";
import type { MembershipRole } from "@/types";

/**
 * Phase 6 logistics server actions. Every action: verified session + RBAC permission
 * (guardTenantAction), Zod, tenant transaction (withTenant), role re-read under lock
 * (requireRoleLocked here or inside the RPC), and one action-log row in the same transaction.
 * No carrier HTTP happens here: bookings, labels, pickups, cancellations and NDR replies are queued.
 */
const MANAGERS = ["tenant_admin", "operations_manager"] as const satisfies readonly MembershipRole[];
const DISPATCHERS = ["tenant_admin", "operations_manager", "warehouse_staff"] as const satisfies readonly MembershipRole[];

function refresh(): void {
  revalidatePath("/logistics", "layout");
  revalidatePath("/orders");
}

const notFound = () => Object.assign(new Error("not found"), { code: "OM002" });

async function currentTenantId(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ id: string | null }>(sql`select app.current_tenant_id()::text as id`);
  const id = rows[0]?.id;
  if (!id) throw Object.assign(new Error("No tenant context"), { code: "42501" });
  return id;
}

/** Runs a jsonb-returning RPC and narrows the one result row. */
async function rpc<T extends Record<string, unknown>>(tx: DbTx, call: ReturnType<typeof sql>): Promise<T> {
  const rows = await tx.execute<{ r: T }>(sql`select ${call} as r`);
  const r = rows[0]?.r;
  if (!r) throw new Error("logistics RPC returned no row");
  return r;
}

const uuidArray = (ids: readonly string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;
const credentialErrors = (fieldErrors: Record<string, string[]>): ActionFailure => ({
  ok: false,
  error: "invalid_input",
  fieldErrors: Object.fromEntries(Object.entries(fieldErrors).map(([k, v]) => [`credentials.${k}`, v])),
});

// ---------------------------------------------------------------------------
// Courier accounts
// ---------------------------------------------------------------------------
async function queueTest(tx: DbTx, connectionId: string, key: string): Promise<string> {
  const rows = await tx.execute<{ id: string }>(sql`select app.rpc_courier_test(${connectionId}::uuid, ${key}) as id`);
  return rows[0].id;
}
const serverKey = () => `ct-${randomUUID().replace(/-/g, "")}`;

export async function createCourierConnectionAction(
  input: z.input<typeof courierCreateSchema>
): Promise<ActionResultWith<{ connectionId: string; status: string; testJobId: string | null }>> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.create");
  if (!guard.ok) return guard.failure;
  const parsed = courierCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const def = COURIERS[v.provider];
  let credentials: Record<string, string> | null = null;
  if (v.mode === "live" && def.credentialFields.length > 0) {
    const creds = parseCourierCredentials(v.provider, v.credentials ?? {});
    if (!creds.ok) return credentialErrors(creds.fieldErrors);
    credentials = creds.values;
  }
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const tenantId = await currentTenantId(tx);
      const connectionId = randomUUID();
      const sealed = credentials ? sealCourierCredentials({ tenantId, connectionId, provider: v.provider, profile: v.profile }, credentials) : null;
      const rows = await tx.execute<{ status: string }>(sql`
        insert into public.courier_connections (
          id, tenant_id, provider, profile, region, sandbox, display_name, external_account_ref, credentials_ciphertext,
          credentials_key_version, credentials_preview, credentials_updated_at, volumetric_divisor, volumetric_unit, pickup_warehouse_id
        ) values (
          ${connectionId}::uuid, ${tenantId}::uuid, ${v.provider}, ${v.profile}, ${v.region}, ${v.mode === "sandbox"}, ${v.displayName},
          ${sealed?.accountRef ?? null}, decode(${sealed?.ciphertextHex ?? null}::text, 'hex'), ${sealed?.keyVersion ?? null}::smallint,
          ${JSON.stringify(sealed?.preview ?? {})}::jsonb, ${sealed ? new Date().toISOString() : null}::timestamptz,
          ${v.volumetricDivisor ?? def.volumetric.divisor}::numeric, ${v.volumetricUnit ?? def.volumetric.unit}, ${v.pickupWarehouseId}::uuid
        ) returning status`);
      // Live keys are verified by the worker, never in this request.
      const testJobId = sealed ? await queueTest(tx, connectionId, serverKey()) : null;
      await logAction(tx, {
        action: AUDIT_ACTIONS.courierConnectionCreated,
        entityType: "courier_connection",
        entityId: connectionId,
        summary: `Added courier ${def.name} (${v.region}, ${v.profile}, ${v.mode})`,
        after: { provider: v.provider, region: v.region, profile: v.profile, mode: v.mode, display_name: v.displayName, pickup_warehouse_id: v.pickupWarehouseId },
        metadata: { fields_provided: credentials ? Object.keys(credentials) : [] },
      });
      return { connectionId, status: rows[0]?.status ?? "pending", testJobId };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "courier-create");
  }
}

type CourierLock = {
  provider: string;
  profile: CourierProfile;
  region: string;
  sandbox: boolean;
  status: string;
  display_name: string | null;
  volumetric_divisor: string;
  volumetric_unit: string;
  pickup_warehouse_id: string | null;
  updated_at: string;
};

/** Locked row after the role check; refuses a stale tab. */
async function lockCourier(tx: DbTx, connectionId: string, expectedUpdatedAt: string): Promise<CourierLock> {
  await requireRoleLocked(tx, MANAGERS);
  const rows = await tx.execute<CourierLock>(sql`
    select provider, profile, region, sandbox, status, display_name, volumetric_divisor::text as volumetric_divisor, volumetric_unit,
      pickup_warehouse_id, updated_at
    from public.courier_connections where id = ${connectionId}::uuid for update`);
  const row = rows[0];
  if (!row) throw notFound();
  assertFresh(row.updated_at, expectedUpdatedAt);
  return row;
}

export async function updateCourierConnectionAction(input: z.input<typeof courierUpdateSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.update");
  if (!guard.ok) return guard.failure;
  const parsed = courierUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const before = await lockCourier(tx, v.connectionId, v.expectedUpdatedAt);
      await tx.execute(sql`
        update public.courier_connections set display_name = ${v.displayName}, volumetric_divisor = ${v.volumetricDivisor}::numeric,
          volumetric_unit = ${v.volumetricUnit}, pickup_warehouse_id = ${v.pickupWarehouseId}::uuid
        where id = ${v.connectionId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.courierConnectionUpdated,
        entityType: "courier_connection",
        entityId: v.connectionId,
        before: {
          display_name: before.display_name,
          volumetric_divisor: before.volumetric_divisor,
          volumetric_unit: before.volumetric_unit,
          pickup_warehouse_id: before.pickup_warehouse_id,
        },
        after: {
          display_name: v.displayName,
          volumetric_divisor: v.volumetricDivisor,
          volumetric_unit: v.volumetricUnit,
          pickup_warehouse_id: v.pickupWarehouseId,
        },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return logisticsFailure(err, "courier-update");
  }
}

/** Replaces the API keys (also the reconnect path after a disconnect). */
export async function rotateCourierCredentialsAction(
  input: z.input<typeof courierRotateSchema>
): Promise<ActionResultWith<{ testJobId: string }>> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.rotate_keys");
  if (!guard.ok) return guard.failure;
  const parsed = courierRotateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const row = await lockCourier(tx, v.connectionId, v.expectedUpdatedAt);
      if (row.sandbox || !isCourierProvider(row.provider) || COURIERS[row.provider].credentialFields.length === 0) {
        throw Object.assign(new Error("connection has no keys"), { code: "OM060", detail: "no_credentials" });
      }
      const creds = parseCourierCredentials(row.provider, v.credentials);
      if (!creds.ok) return creds;
      const tenantId = await currentTenantId(tx);
      const sealed = sealCourierCredentials({ tenantId, connectionId: v.connectionId, provider: row.provider, profile: row.profile }, creds.values);
      await tx.execute(sql`
        update public.courier_connections set credentials_ciphertext = decode(${sealed.ciphertextHex}, 'hex'),
          credentials_key_version = ${sealed.keyVersion}::smallint, credentials_preview = ${JSON.stringify(sealed.preview)}::jsonb,
          credentials_updated_at = now(), external_account_ref = ${sealed.accountRef}
        where id = ${v.connectionId}::uuid`);
      const testJobId = await queueTest(tx, v.connectionId, serverKey());
      await logAction(tx, {
        action: AUDIT_ACTIONS.courierCredentialUpdated,
        entityType: "courier_connection",
        entityId: v.connectionId,
        summary: `Replaced access keys for ${COURIERS[row.provider].name}`,
        before: { status: row.status },
        after: { status: "pending" },
        metadata: { provider: row.provider, profile: row.profile, fields_rotated: Object.keys(creds.values), key_version: sealed.keyVersion },
      });
      return { ok: true as const, testJobId };
    });
    if (!data.ok) return credentialErrors(data.fieldErrors);
    refresh();
    return { ok: true, data: { testJobId: data.testJobId } };
  } catch (err) {
    return logisticsFailure(err, "courier-rotate");
  }
}

/** New webhook signing secret. Shown once in the result; only the encrypted form is stored. */
export async function rotateCourierWebhookSecretAction(
  input: z.input<typeof courierRefSchema>
): Promise<ActionResultWith<{ secret: string; webhookPath: string }>> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.rotate_webhook");
  if (!guard.ok) return guard.failure;
  const parsed = courierRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const secret = await withTenant(async (tx) => {
      const row = await lockCourier(tx, v.connectionId, v.expectedUpdatedAt);
      if (row.provider === "manual_transport" || row.status === "disconnected") {
        throw Object.assign(new Error("connection has no webhook"), { code: "OM060", detail: "connection_inactive" });
      }
      const created = createWebhookSecret(await currentTenantId(tx), v.connectionId);
      await tx.execute(sql`
        update public.courier_connections set webhook_secret_ciphertext = decode(${created.ciphertextHex}, 'hex'),
          webhook_secret_key_version = ${created.keyVersion}::smallint, webhook_secret_updated_at = now()
        where id = ${v.connectionId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.courierCredentialUpdated,
        entityType: "courier_connection",
        entityId: v.connectionId,
        summary: "Replaced the webhook signing key",
        metadata: { provider: row.provider, kind: "webhook", key_version: created.keyVersion },
      });
      return created.plain;
    });
    refresh();
    return { ok: true, data: { secret, webhookPath: `/api/webhooks/courier/${v.connectionId}` } };
  } catch (err) {
    return logisticsFailure(err, "courier-webhook-rotate");
  }
}

export async function testCourierConnectionAction(input: z.input<typeof courierTestSchema>): Promise<ActionResultWith<{ jobId: string }>> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.test");
  if (!guard.ok) return guard.failure;
  const parsed = courierTestSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const jobId = await withTenant(async (tx) => {
      const id = await queueTest(tx, v.connectionId, v.idempotencyKey);
      await logAction(tx, { action: AUDIT_ACTIONS.courierConnectionTestQueued, entityType: "courier_connection", entityId: v.connectionId, metadata: { job_id: id } });
      return id;
    });
    refresh();
    return { ok: true, data: { jobId } };
  } catch (err) {
    return logisticsFailure(err, "courier-test");
  }
}

/** Stops the account and wipes both secrets. Refused while bookings or cancellations are in flight. */
export async function disconnectCourierAction(input: z.input<typeof courierRefSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.disconnect");
  if (!guard.ok) return guard.failure;
  const parsed = courierRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const row = await lockCourier(tx, v.connectionId, v.expectedUpdatedAt);
      const rows = await tx.execute<{ n: number }>(sql`select app.rpc_courier_disconnect(${v.connectionId}::uuid) as n`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.courierConnectionDisconnected,
        entityType: "courier_connection",
        entityId: v.connectionId,
        before: { status: row.status },
        after: { status: "disconnected" },
        metadata: { provider: row.provider, jobs_cancelled: rows[0]?.n ?? 0 },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return logisticsFailure(err, "courier-disconnect");
  }
}

/** Sandbox and local-transport accounts hold no keys, so reconnecting is a status change. */
export async function reconnectCourierAction(input: z.input<typeof courierRefSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.reconnect");
  if (!guard.ok) return guard.failure;
  const parsed = courierRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const row = await lockCourier(tx, v.connectionId, v.expectedUpdatedAt);
      if (row.status !== "disconnected" || (!row.sandbox && row.provider !== "manual_transport")) {
        throw Object.assign(new Error("needs keys"), { code: "OM060", detail: "connection_inactive" });
      }
      // The table trigger turns 'pending' into 'sandbox' or 'connected' for these accounts.
      await tx.execute(sql`update public.courier_connections set status = 'pending' where id = ${v.connectionId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.courierConnectionUpdated,
        entityType: "courier_connection",
        entityId: v.connectionId,
        summary: "Reconnected the courier account",
        before: { status: "disconnected" },
        after: { status: row.sandbox ? "sandbox" : "connected" },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return logisticsFailure(err, "courier-reconnect");
  }
}

/** Only a disconnected account that no shipment, rule or manifest refers to. */
export async function deleteCourierConnectionAction(input: z.input<typeof courierRefSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("logistics.couriers", "logistics.courier.delete");
  if (!guard.ok) return guard.failure;
  const parsed = courierRefSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      const row = await lockCourier(tx, v.connectionId, v.expectedUpdatedAt);
      if (row.status !== "disconnected") throw Object.assign(new Error("still connected"), { code: "OM060", detail: "still_connected" });
      await tx.execute(sql`delete from public.courier_connections where id = ${v.connectionId}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.courierConnectionRemoved,
        entityType: "courier_connection",
        entityId: v.connectionId,
        before: { provider: row.provider, profile: row.profile, region: row.region, sandbox: row.sandbox },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return logisticsFailure(err, "courier-delete");
  }
}

// ---------------------------------------------------------------------------
// Shipping rules
// ---------------------------------------------------------------------------
type RuleRow = {
  id: string;
  name: string;
  priority: number;
  conditions: Record<string, unknown>;
  courier_connection_id: string;
  service_code: string | null;
  is_active: boolean;
  updated_at: string;
};
async function lockRule(tx: DbTx, ruleId: string, expectedUpdatedAt: string | undefined): Promise<Omit<RuleRow, "updated_at">> {
  const rows = await tx.execute<RuleRow>(sql`
    select id, name, priority, conditions, courier_connection_id, service_code, is_active, updated_at
    from public.shipping_rules where id = ${ruleId}::uuid for update`);
  if (!rows[0]) throw notFound();
  const { updated_at, ...rule } = rows[0];
  assertFresh(updated_at, expectedUpdatedAt);
  return rule;
}

export async function saveShippingRuleAction(input: z.input<typeof shippingRuleSaveSchema>): Promise<ActionResultWith<{ ruleId: string }>> {
  const guard = await guardTenantAction("logistics.rules", "logistics.rule.save");
  if (!guard.ok) return guard.failure;
  const parsed = shippingRuleSaveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const result = await withTenant(async (tx): Promise<ActionResultWith<{ ruleId: string }>> => {
      await requireRoleLocked(tx, MANAGERS);
      const conn = await tx.execute<{ provider: string; profile: CourierProfile }>(sql`
        select provider, profile from public.courier_connections where id = ${v.courierConnectionId}::uuid`);
      const c = conn[0];
      if (!c || !isCourierProvider(c.provider)) throw notFound();
      const services = COURIERS[c.provider].services.filter((s) => s.profile === c.profile);
      if (services.length === 0) return { ok: false, error: "invalid_input", fieldErrors: { courierConnectionId: ["not_automatable"] } };
      if (v.serviceCode && !services.some((s) => s.code === v.serviceCode)) {
        return { ok: false, error: "invalid_input", fieldErrors: { serviceCode: ["unknown_service"] } };
      }
      const before = v.ruleId ? await lockRule(tx, v.ruleId, v.expectedUpdatedAt) : null;
      const ruleId = v.ruleId ?? randomUUID();
      const conditions = JSON.stringify(v.conditions);
      if (before) {
        await tx.execute(sql`
          update public.shipping_rules set name = ${v.name}, priority = ${v.priority}, conditions = ${conditions}::jsonb,
            courier_connection_id = ${v.courierConnectionId}::uuid, service_code = ${v.serviceCode}, is_active = ${v.isActive}
          where id = ${ruleId}::uuid`);
      } else {
        await tx.execute(sql`
          insert into public.shipping_rules (id, tenant_id, name, priority, conditions, courier_connection_id, service_code, is_active)
          values (${ruleId}::uuid, app.current_tenant_id(), ${v.name}, ${v.priority}, ${conditions}::jsonb, ${v.courierConnectionId}::uuid,
            ${v.serviceCode}, ${v.isActive})`);
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.shippingRuleSaved,
        entityType: "shipping_rule",
        entityId: ruleId,
        before,
        after: {
          id: ruleId,
          name: v.name,
          priority: v.priority,
          conditions: v.conditions,
          courier_connection_id: v.courierConnectionId,
          service_code: v.serviceCode,
          is_active: v.isActive,
        },
      });
      return { ok: true, data: { ruleId } };
    });
    if (result.ok) refresh();
    return result;
  } catch (err) {
    return logisticsFailure(err, "shipping-rule-save");
  }
}

export async function deleteShippingRuleAction(input: z.input<typeof shippingRuleDeleteSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("logistics.rules", "logistics.rule.delete");
  if (!guard.ok) return guard.failure;
  const parsed = shippingRuleDeleteSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await requireRoleLocked(tx, MANAGERS);
      const before = await lockRule(tx, v.ruleId, v.expectedUpdatedAt);
      await tx.execute(sql`delete from public.shipping_rules where id = ${v.ruleId}::uuid`);
      await logAction(tx, { action: AUDIT_ACTIONS.shippingRuleDeleted, entityType: "shipping_rule", entityId: v.ruleId, before });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return logisticsFailure(err, "shipping-rule-delete");
  }
}

// ---------------------------------------------------------------------------
// Routing, rates, dispatch
// ---------------------------------------------------------------------------
/** Marks an Amazon / storefront order as self-ship or marketplace-managed. */
export async function setOrderShippingModeAction(input: z.input<typeof orderShippingModeSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("orders.manage", "logistics.order.shipping_mode");
  if (!guard.ok) return guard.failure;
  const parsed = orderShippingModeSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    await withTenant(async (tx) => {
      await tx.execute(sql`select app.rpc_order_shipping_mode_set(${v.orderId}::uuid, ${v.mode}, ${v.expectedUpdatedAt}::timestamptz)`);
      await logAction(tx, { action: AUDIT_ACTIONS.orderShippingModeChanged, entityType: "order", entityId: v.orderId, after: { shipping_mode: v.mode } });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return logisticsFailure(err, "order-shipping-mode");
  }
}

async function readContext(orderId: string): Promise<ShippingContext> {
  return withTenant(async (tx) => {
    await requireRoleLocked(tx, DISPATCHERS);
    const ctx = await loadShippingContext(tx, orderId);
    if (!ctx) throw notFound();
    return ctx;
  });
}

/** Read-only comparison. Amounts are returned only to roles that may see freight cost. */
export async function shopRatesAction(input: z.input<typeof rateShopSchema>): Promise<ActionResultWith<RateShopResult>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.rates");
  if (!guard.ok) return guard.failure;
  const parsed = rateShopSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const ctx = await readContext(v.orderId);
    return { ok: true, data: await shopRates(ctx, toShipBoxes(v.boxes, v.weightUnit, v.dimensionUnit), can(guard.session.role, "logistics.view_cost")) };
  } catch (err) {
    return logisticsFailure(err, "rate-shop");
  }
}

type DispatchInput = Pick<
  z.output<typeof shipmentCreateSchema>,
  "orderId" | "labelFormat" | "courierConnectionId" | "serviceCode" | "manual" | "ewayBillNumber" | "ewayBillValidUntil" | "idempotencyKey"
> & { boxes: ShipBox[]; canEnterCost: boolean };

async function dispatch(v: DispatchInput): Promise<ActionResultWith<ShipmentCreated>> {
  const ctx = await readContext(v.orderId);
  const payload: Record<string, unknown> = {
    order_id: v.orderId,
    label_format: v.labelFormat,
    eway_bill_number: v.ewayBillNumber,
    eway_bill_valid_until: v.ewayBillValidUntil,
    boxes: v.boxes.map((b) => ({
      weight_kg: b.weightKg,
      length_cm: b.lengthCm,
      width_cm: b.widthCm,
      height_cm: b.heightCm,
      contents: b.contents.map((c) => ({ order_item_id: c.orderItemId, quantity: c.quantity })),
    })),
  };
  let ruleId: string | null = null;
  if (ctx.mode === "marketplace_managed") {
    // A courier chosen for a marketplace-managed order is a mistake, not a preference: refuse it.
    if (v.manual || v.courierConnectionId) return { ok: false, error: "shipping_route", detail: "marketplace_managed" };
    payload.route = "marketplace";
  } else if (v.boxes.length === 0) {
    return { ok: false, error: "invalid_input", fieldErrors: { boxes: ["required"] } };
  } else if (v.manual) {
    payload.route = "manual";
    payload.transporter_name = v.manual.transporterName;
    payload.vehicle_number = v.manual.vehicleNumber;
    payload.lr_number = v.manual.lrNumber;
    if (v.manual.freight !== null) {
      if (!v.canEnterCost) return { ok: false, error: "invalid_input", fieldErrors: { "manual.freight": ["not_permitted"] } };
      payload.quoted_freight = v.manual.freight;
    }
    if (v.courierConnectionId) payload.courier_connection_id = v.courierConnectionId;
  } else {
    const picked = await selectService(ctx, v.boxes, v);
    if (!("quote" in picked)) return { ok: false, error: "courier_inactive", detail: picked.code };
    ruleId = picked.rule?.id ?? null;
    Object.assign(payload, {
      route: "courier",
      courier_connection_id: picked.courier.id,
      service_code: picked.quote.serviceCode,
      service_name: picked.quote.serviceName,
      carrier: picked.quote.carrier,
      quoted_freight: picked.quote.amount,
      quoted_currency: picked.quote.currency,
      estimated_delivery_at: picked.quote.estimatedDeliveryAt,
    });
  }
  const data = await withTenant(async (tx): Promise<ShipmentCreated> => {
    const r = await rpc<{ shipment_id: string; status: ShipmentStatus; awb: string | null; job_id: string | null; billable_weight_kg: string; replayed: boolean }>(
      tx,
      sql`app.rpc_shipment_create(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey})`
    );
    const row = await tx.execute<{ sandbox: boolean }>(sql`select sandbox from public.shipments where id = ${r.shipment_id}::uuid`);
    if (!r.replayed) {
      await logAction(tx, {
        action: AUDIT_ACTIONS.shipmentCreated,
        entityType: "shipment",
        entityId: r.shipment_id,
        after: {
          order_id: v.orderId,
          route: payload.route,
          status: r.status,
          awb: r.awb,
          service_code: payload.service_code ?? null,
          transporter_name: payload.transporter_name ?? null,
          boxes: v.boxes.length,
          billable_weight_kg: r.billable_weight_kg,
          eway_bill_number: v.ewayBillNumber,
        },
        metadata: { shipping_rule_id: ruleId },
      });
    }
    return { shipmentId: r.shipment_id, status: r.status, awb: r.awb, jobId: r.job_id, sandbox: row[0]?.sandbox ?? false, replayed: r.replayed };
  });
  return { ok: true, data };
}

export async function createShipmentAction(input: z.input<typeof shipmentCreateSchema>): Promise<ActionResultWith<ShipmentCreated>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.shipment.create");
  if (!guard.ok) return guard.failure;
  const parsed = shipmentCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const result = await dispatch({
      ...v,
      boxes: toShipBoxes(v.boxes, v.weightUnit, v.dimensionUnit),
      canEnterCost: can(guard.session.role, "logistics.view_cost"),
    });
    if (result.ok) refresh();
    return result;
  } catch (err) {
    return logisticsFailure(err, "shipment-create");
  }
}

/** One parcel per order, courier chosen by the rules. Each order commits on its own. */
export async function bulkDispatchAction(input: z.input<typeof bulkDispatchSchema>): Promise<ActionResultWith<BulkDispatchResult>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.shipment.bulk_create");
  if (!guard.ok) return guard.failure;
  const parsed = bulkDispatchSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const weights = await withTenant(async (tx) => {
      const rows = await tx.execute<{ order_id: string; weight: string | null }>(sql`
        select i.order_id, case when bool_and(coalesce(p.weight_kg, 0) > 0) then round(sum(i.quantity * p.weight_kg), 4)::text end as weight
        from public.order_items i left join public.products p on p.tenant_id = i.tenant_id and p.id = i.product_id
        where i.order_id = any(${uuidArray(v.orderIds)}) group by i.order_id`);
      return new Map(rows.map((r) => [r.order_id, r.weight]));
    });
    const results: BulkDispatchResult = [];
    for (const orderId of v.orderIds) {
      const weight = weights.get(orderId);
      let res: ActionResultWith<ShipmentCreated>;
      if (!weight) {
        res = { ok: false, error: "invalid_input", detail: "weight_missing" };
      } else {
        try {
          res = await dispatch({
            orderId,
            labelFormat: v.labelFormat,
            courierConnectionId: null,
            serviceCode: null,
            manual: null,
            ewayBillNumber: null,
            ewayBillValidUntil: null,
            idempotencyKey: `${v.idempotencyKey}:${orderId.replace(/-/g, "")}`,
            boxes: toShipBoxes([{ ...v.carton, weight, contents: [] }], "kg", v.carton.dimensionUnit),
            canEnterCost: false,
          });
        } catch (err) {
          // One refused order must not stop the rest; unexpected errors are rethrown by the mapper.
          res = logisticsFailure(err, "shipment-bulk-create");
        }
      }
      results.push(
        res.ok
          ? { orderId, ok: true, shipmentId: res.data.shipmentId, error: null, detail: null }
          : { orderId, ok: false, shipmentId: null, error: res.error, detail: res.detail ?? null }
      );
    }
    refresh();
    return { ok: true, data: results };
  } catch (err) {
    return logisticsFailure(err, "shipment-bulk-create");
  }
}

export async function cancelShipmentAction(input: z.input<typeof shipmentCancelSchema>): Promise<ActionResultWith<{ status: string }>> {
  const guard = await guardTenantAction("logistics.cancel", "logistics.shipment.cancel");
  if (!guard.ok) return guard.failure;
  const parsed = shipmentCancelSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const r = await rpc<{ status: string; previous_status: string; replayed: boolean }>(
        tx,
        sql`app.rpc_shipment_cancel(${v.shipmentId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.reason}, ${v.idempotencyKey})`
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.shipmentCancelled,
          entityType: "shipment",
          entityId: v.shipmentId,
          before: { status: r.previous_status },
          after: { status: r.status },
          metadata: { reason: v.reason },
        });
      }
      return { status: r.status };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "shipment-cancel");
  }
}

export async function schedulePickupAction(input: z.input<typeof pickupScheduleSchema>): Promise<ActionResultWith<{ count: number }>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.pickup.schedule");
  if (!guard.ok) return guard.failure;
  const parsed = pickupScheduleSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const r = await rpc<{ count: number; replayed: boolean }>(
        tx,
        sql`app.rpc_pickup_schedule(${uuidArray(v.shipmentIds)}, ${v.pickupAt}::timestamptz, ${v.idempotencyKey})`
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.shipmentPickupScheduled,
          entityType: "shipment",
          entityId: v.shipmentIds.length === 1 ? v.shipmentIds[0] : null,
          summary: `Scheduled pickup for ${r.count} shipment(s)`,
          metadata: { shipment_ids: v.shipmentIds, pickup_at: v.pickupAt },
        });
      }
      return { count: r.count };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "pickup-schedule");
  }
}

/** Stores the printable sheet. A Storage outage does not undo the manifest: the route renders it. */
async function storeManifest(tenantId: string, manifestId: string): Promise<void> {
  try {
    const doc = await withTenant((tx) => loadManifestDocument(tx, manifestId));
    if (!doc) return;
    const path = `${tenantId}/manifests/${manifestId}.pdf`;
    await uploadShippingDocument(tenantId, path, renderManifest(doc.manifest));
    await withTenant((tx) => tx.execute(sql`select app.rpc_manifest_document_set(${manifestId}::uuid, ${path})`));
  } catch (err) {
    console.error(`[logistics] manifest ${manifestId} could not be stored`, err instanceof Error ? err.message : typeof err);
  }
}

export async function createManifestAction(
  input: z.input<typeof manifestCreateSchema>
): Promise<ActionResultWith<{ manifestId: string; manifestNumber: string }>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.manifest.create");
  if (!guard.ok) return guard.failure;
  const parsed = manifestCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const { tenantId, ...data } = await withTenant(async (tx) => {
      const r = await rpc<{ manifest_id: string; manifest_number: string; count: number; replayed: boolean }>(
        tx,
        sql`app.rpc_manifest_create(${uuidArray(v.shipmentIds)}, ${v.idempotencyKey})`
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.manifestCreated,
          entityType: "pickup_manifest",
          entityId: r.manifest_id,
          after: { manifest_number: r.manifest_number, shipments: r.count },
          metadata: { shipment_ids: v.shipmentIds },
        });
      }
      return { tenantId: await currentTenantId(tx), manifestId: r.manifest_id, manifestNumber: r.manifest_number };
    });
    await storeManifest(tenantId, data.manifestId);
    refresh();
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "manifest-create");
  }
}

/** Driver collected the parcels: all shipments become picked up, orders ship and stock leaves. */
export async function handoverManifestAction(input: z.input<typeof manifestHandoverSchema>): Promise<ActionResultWith<{ count: number }>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.manifest.handover");
  if (!guard.ok) return guard.failure;
  const parsed = manifestHandoverSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const r = await rpc<{ manifest_number: string; count: number; replayed: boolean }>(
        tx,
        sql`app.rpc_manifest_handover(${v.manifestId}::uuid, ${v.idempotencyKey})`
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.manifestHandedOver,
          entityType: "pickup_manifest",
          entityId: v.manifestId,
          before: { status: "draft" },
          after: { status: "handed_over" },
          metadata: { manifest_number: r.manifest_number, shipments: r.count },
        });
      }
      return { count: r.count };
    });
    refresh();
    revalidatePath("/inventory");
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "manifest-handover");
  }
}

/** Re-fetch a label or ask the carrier for the latest tracking. */
export async function syncShipmentAction(input: z.input<typeof shipmentSyncSchema>): Promise<ActionResultWith<{ jobId: string }>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.shipment.sync");
  if (!guard.ok) return guard.failure;
  const parsed = shipmentSyncSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const jobType = v.kind === "label" ? "label_fetch" : "tracking_poll";
  try {
    const jobId = await withTenant(async (tx) => {
      const rows = await tx.execute<{ id: string }>(sql`select app.rpc_shipment_sync(${v.shipmentId}::uuid, ${jobType}, ${v.idempotencyKey}) as id`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.shipmentSyncQueued,
        entityType: "shipment",
        entityId: v.shipmentId,
        metadata: { job_type: jobType, job_id: rows[0].id },
      });
      return rows[0].id;
    });
    refresh();
    return { ok: true, data: { jobId } };
  } catch (err) {
    return logisticsFailure(err, "shipment-sync");
  }
}

/** Turns off the public tracking page of one shipment for good (link leaked, buyer asks for privacy). Managers only. */
export async function revokeTrackingLinkAction(input: z.input<typeof trackingLinkRevokeSchema>): Promise<ActionResultWith<{ replayed: boolean }>> {
  const guard = await guardTenantAction("logistics.cancel", "logistics.shipment.revoke_tracking");
  if (!guard.ok) return guard.failure;
  const parsed = trackingLinkRevokeSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const r = await rpc<{ awb: string; replayed: boolean }>(tx, sql`app.rpc_shipment_tracking_revoke(${v.shipmentId}::uuid)`);
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.shipmentTrackingRevoked,
          entityType: "shipment",
          entityId: v.shipmentId,
          summary: `Public tracking link of ${r.awb} revoked`,
          before: { public_tracking: "active" },
          after: { public_tracking: "revoked" },
        });
      }
      return { replayed: r.replayed };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "shipment-revoke-tracking");
  }
}

/** Sandbox simulator step, or a manual status for local transport. Live carriers are refused. */
export async function recordShipmentEventAction(input: z.input<typeof shipmentEventSchema>): Promise<ActionResultWith<{ status: string }>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.shipment.record_event");
  if (!guard.ok) return guard.failure;
  const parsed = shipmentEventSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const r = await rpc<{ status: string; previous_status: string; sandbox: boolean; replayed: boolean }>(
        tx,
        sql`app.rpc_shipment_record_event(${v.shipmentId}::uuid, ${v.status}, ${v.location}, ${v.reasonCode}, ${v.idempotencyKey})`
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.shipmentStatusRecorded,
          entityType: "shipment",
          entityId: v.shipmentId,
          before: { status: r.previous_status },
          after: { status: r.status },
          metadata: { sandbox: r.sandbox, reason_code: v.reasonCode },
        });
      }
      return { status: r.status };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "shipment-event");
  }
}

// ---------------------------------------------------------------------------
// NDR and RTO
// ---------------------------------------------------------------------------
export async function submitNdrAction(input: z.input<typeof ndrActionSchema>): Promise<ActionResultWith<{ status: string }>> {
  const guard = await guardTenantAction("logistics.ndr", "logistics.ndr.submit");
  if (!guard.ok) return guard.failure;
  const parsed = ndrActionSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const payload: Record<string, string> = {};
      if (v.action === "update_contact" && v.phone) payload.phone = v.phone;
      if (v.action === "update_contact" && v.addressLine) payload.address_line = v.addressLine;
      if (v.note) payload.note = v.note;
      const r = await rpc<{ status: string; shipment_id: string; replayed: boolean }>(
        tx,
        sql`app.rpc_ndr_action(${v.caseId}::uuid, ${v.action}, ${JSON.stringify(payload)}::jsonb, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey})`
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.ndrActionSubmitted,
          entityType: "ndr_case",
          entityId: v.caseId,
          before: { status: "open" },
          after: { status: r.status, action: v.action },
          // Which contact fields changed, never the buyer's phone or address.
          metadata: { shipment_id: r.shipment_id, fields: Object.keys(payload) },
        });
      }
      return { status: r.status };
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "ndr-action");
  }
}

export async function receiveRtoAction(
  input: z.input<typeof rtoReceiveSchema>
): Promise<ActionResultWith<{ receiptId: string; completed: boolean; remaining: string }>> {
  const guard = await guardTenantAction("logistics.rto", "logistics.rto.receive");
  if (!guard.ok) return guard.failure;
  const parsed = rtoReceiveSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const payload = {
    awb: v.awb,
    items: v.items.map((i) => ({
      order_item_id: i.orderItemId,
      ...(i.componentId ? { component_id: i.componentId } : {}),
      available_qty: i.availableQty,
      damaged_qty: i.damagedQty,
    })),
    complete: v.closeShort,
    reason: v.reason,
    credit_note_id: v.creditNoteId,
    ...(v.batches.length > 0 && { batches: toRpcBatches(v.batches) }),
  };
  try {
    const data = await withTenant(async (tx) => {
      const r = await rpc<{ receipt_id: string; shipment_id: string; order_id: string; completed: boolean; remaining: string; replayed: boolean }>(
        tx,
        sql`app.rpc_rto_receive(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey})`
      );
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.shipmentRtoReceived,
          entityType: "shipment",
          entityId: r.shipment_id,
          after: { receipt_id: r.receipt_id, completed: r.completed, remaining: r.remaining, items: payload.items, credit_note_id: v.creditNoteId, ...(payload.batches && { batches: payload.batches }) },
          metadata: { order_id: r.order_id, reason: v.reason },
        });
      }
      return { receiptId: r.receipt_id, completed: r.completed, remaining: r.remaining };
    });
    refresh();
    revalidatePath("/inventory");
    return { ok: true, data };
  } catch (err) {
    return logisticsFailure(err, "rto-receive");
  }
}

/** Sandbox Mode: run this workspace's queued sandbox courier jobs now. Live jobs wait for the cron worker. */
export async function runSandboxCourierAction(): Promise<ActionResultWith<CourierRunSummary>> {
  const guard = await guardTenantAction("logistics.dispatch", "logistics.sandbox.run");
  if (!guard.ok) return guard.failure;
  try {
    const tenantId = await withTenant(async (tx) => {
      await requireRoleLocked(tx, DISPATCHERS);
      return currentTenantId(tx);
    });
    const summary = await runCourierWorker({ tenantId, sandboxOnly: true, limit: 50 });
    await withTenant((tx) =>
      logAction(tx, {
        action: AUDIT_ACTIONS.courierSandboxRun,
        entityType: "shipment",
        entityId: null,
        summary: `Processed ${summary.claimed} sandbox courier jobs`,
        metadata: { ...summary },
      })
    );
    refresh();
    return { ok: true, data: summary };
  } catch (err) {
    return logisticsFailure(err, "courier-sandbox-run");
  }
}
