"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { can, PERMISSIONS, type Permission } from "@/lib/auth/rbac";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionFailure, ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { orderReallocateSchema } from "@/lib/inventory/schemas";
import { ordersFailure } from "@/lib/orders/action-helpers";
import { toRpcAddress } from "@/lib/orders/dto";
import { loadB2bBuyer, priceForDocument, priceServiceLine, repriceOrderLine, tenantBaseCurrency, type BuyerContext } from "@/lib/orders/pricing";
import { taxNotesForAudit } from "@/lib/orders/pricing-core";
import { openSessionCurrency } from "@/lib/orders/queries";
import { prepareTaxCodeSaves } from "@/lib/orders/save-tax-codes";
import {
  channelFetchSchema,
  documentLineSchema,
  orderCreateSchema,
  orderLineTaxSchema,
  orderSyncJobSchema,
  orderTaxCheckedSchema,
  orderTransitionSchema,
  orderTransportSchema,
} from "@/lib/orders/schemas";
import { loadDefaultTransport } from "@/lib/tax/transport";

/**
 * Orders: guard (RBAC) -> Zod -> withTenant (verified session, app.current_tenant_id, RLS) ->
 * server-side pricing -> ledger_writer RPC (role re-check under lock, idempotency, atomic stock,
 * totals re-verification) -> logAction in the same transaction (skipped on idempotent replay).
 */

function revalidateOrders(): void {
  revalidatePath("/orders");
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
}

export type OrderCreateResult = {
  orderId: string;
  orderNumber: string;
  status: string;
  stockShort: boolean;
  replayed: boolean;
};

export type OrderCreateFailure = ActionFailure & {
  /** The order that already has this store's order number. */
  existingOrder?: { id: string; number: string };
};

/** A cancelled order frees its number (orders_tenant_store_ref_key), so only a live one is named. */
async function findStoreOrder(storeId: string, orderRef: string): Promise<{ id: string; number: string } | undefined> {
  const rows = await withTenant((tx) =>
    tx.execute<{ id: string; order_number: string | null }>(sql`
      select id, order_number from public.orders
      where manual_store_id = ${storeId}::uuid and lower(btrim(store_order_ref)) = lower(btrim(${orderRef})) and status <> 'cancelled'
      limit 1`)
  );
  return rows[0] ? { id: rows[0].id, number: rows[0].order_number ?? orderRef } : undefined;
}

export async function createOrderAction(
  input: z.input<typeof orderCreateSchema>
): Promise<{ ok: true; data: OrderCreateResult } | OrderCreateFailure> {
  const guard = await guardTenantAction("orders.manage", "orders.create");
  if (!guard.ok) return guard.failure;
  const parsed = orderCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const buyer: BuyerContext | null = v.b2bAccountId ? await loadB2bBuyer(tx, v.b2bAccountId) : null;
      const currency = v.currency ?? buyer?.currency ?? (await tenantBaseCurrency(tx));
      const placeOfSupply = v.placeOfSupply ?? buyer?.placeOfSupply ?? null;
      const priced = await priceForDocument(tx, {
        taxProfileId: v.taxProfileId,
        currency,
        lines: v.lines,
        placeOfSupply,
        buyerCountry: buyer?.countryCode ?? v.shippingAddress.countryCode ?? v.billingAddress.countryCode ?? null,
        buyerTaxId: v.customer.taxId ?? buyer?.taxId ?? null,
        reverseCharge: v.reverseCharge,
        taxExempt: buyer?.taxExempt ?? false,
        cashRounding: false,
        allowPriceOverride: true,
        allowTaxOverride: can(guard.session.role, "tax.override"),
      });
      const payload = {
        channel: v.channel,
        manual_store_id: v.manualStoreId,
        store_order_ref: v.storeOrderRef,
        confirm: v.confirm,
        currency,
        warehouse_id: v.warehouseId,
        b2b_account_id: v.b2bAccountId,
        payment_type: v.paymentType,
        tax_profile_id: priced.taxProfileId,
        customer: {
          name: v.customer.name,
          phone: v.customer.phone,
          email: v.customer.email,
          tax_id: v.customer.taxId,
        },
        billing_address: toRpcAddress(v.billingAddress),
        shipping_address: toRpcAddress(v.shippingAddress),
        place_of_supply: placeOfSupply,
        sla_due_at: v.slaDueAt,
        notes: v.notes,
        reverse_charge: priced.reverseCharge,
        supply_type: priced.supplyType,
        lines: priced.lines,
        totals: priced.totals,
      };
      const saveTaxCodes = await prepareTaxCodeSaves(tx, guard.session.role, v.lines);
      const rows = await tx.execute<{
        order_id: string;
        order_number: string;
        status: string;
        stock_short: boolean;
        replayed: boolean;
      }>(sql`select * from app.rpc_order_create(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey})`);
      const row = rows[0];
      if (!row) throw new Error("rpc_order_create returned no row");
      if (!row.replayed) {
        const taxNotes = taxNotesForAudit(priced.lines);
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderCreated,
          entityType: "order",
          entityId: row.order_id,
          summary: `Order ${row.order_number} created (${v.channel})`,
          metadata: {
            order_number: row.order_number,
            channel: v.channel,
            status: row.status,
            currency,
            grand_total: priced.totals.grand_total,
            lines: priced.lines.length,
            b2b_account_id: v.b2bAccountId,
            ...(v.manualStoreId ? { manual_store_id: v.manualStoreId, store_order_ref: v.storeOrderRef } : {}),
            stock_short: row.stock_short,
            ...(taxNotes.length ? { tax_notes: taxNotes } : {}),
          },
        });
        await saveTaxCodes(`order ${row.order_number}`);
      }
      return {
        orderId: row.order_id,
        orderNumber: row.order_number,
        status: row.status,
        stockShort: row.stock_short,
        replayed: row.replayed,
      };
    });
    revalidateOrders();
    return { ok: true, data };
  } catch (err) {
    const failure = ordersFailure(err, "orders-create");
    if (failure.error === "duplicate" && failure.fieldErrors?.storeOrderRef && v.manualStoreId && v.storeOrderRef) {
      return { ...failure, existingOrder: await findStoreOrder(v.manualStoreId, v.storeOrderRef) };
    }
    return failure;
  }
}

export type OrderTransitionResult = { orderId: string; fromStatus: string; toStatus: string; replayed: boolean };

/** Confirm / cancel need orders.manage; pick-pack-ship-deliver-return need orders.fulfil. */
export async function transitionOrderAction(
  input: z.input<typeof orderTransitionSchema>
): Promise<ActionResultWith<OrderTransitionResult>> {
  const parsed = orderTransitionSchema.safeParse(input);
  const permission: Permission =
    parsed.success && (parsed.data.toStatus === "confirmed" || parsed.data.toStatus === "cancelled")
      ? "orders.manage"
      : "orders.fulfil";
  const guard = await guardTenantAction(permission, "orders.transition");
  if (!guard.ok) return guard.failure;
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ order_id: string; from_status: string; to_status: string; replayed: boolean }>(sql`
        select * from app.rpc_order_transition(
          ${v.orderId}::uuid, ${v.toStatus}, ${v.expectedUpdatedAt}::timestamptz, ${v.reason},
          ${v.returnCondition}, ${v.carrier}, ${v.trackingNumber}, ${v.idempotencyKey}
        )
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_order_transition returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: v.toStatus === "cancelled" ? AUDIT_ACTIONS.orderCancelled : AUDIT_ACTIONS.orderStatusChanged,
          entityType: "order",
          entityId: row.order_id,
          summary: `Order ${row.from_status} -> ${row.to_status}`,
          before: { status: row.from_status },
          after: { status: row.to_status },
          metadata: {
            reason: v.reason,
            return_condition: v.returnCondition,
            carrier: v.carrier,
            tracking_number: v.trackingNumber,
          },
        });
      }
      return { orderId: row.order_id, fromStatus: row.from_status, toStatus: row.to_status, replayed: row.replayed };
    });
    revalidateOrders();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "orders-transition");
  }
}

/**
 * Another configured tax code on one line of an order without an issued invoice. The browser sends the code and maybe a
 * reason; the line is priced here and app.rpc_order_tax_override re-checks role, version, invoice state and rate.
 */
export async function overrideOrderLineTaxAction(
  input: z.input<typeof orderLineTaxSchema>
): Promise<ActionResultWith<{ orderId: string; replayed: boolean }>> {
  const guard = await guardTenantAction("tax.override", "orders.tax_override");
  if (!guard.ok) return guard.failure;
  const parsed = orderLineTaxSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["tax.override"]);
      const line = await repriceOrderLine(tx, v.orderId, v.lineNo, v.taxCode);
      const saveTaxCodes = await prepareTaxCodeSaves(tx, guard.session.role, v.saveTaxCodeOnItem ? [await savedLineItem(tx, v.orderId, v.lineNo, v.taxCode)] : []);
      const rows = await tx.execute<{
        order_id: string;
        order_number: string | null;
        before: Record<string, unknown> | null;
        after: Record<string, unknown> | null;
        replayed: boolean;
      }>(sql`
        select * from app.rpc_order_tax_override(${v.orderId}::uuid, ${v.expectedUpdatedAt}::timestamptz,
          ${JSON.stringify({ ...line, reason: v.reason })}::jsonb, ${v.idempotencyKey})
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_order_tax_override returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderTaxOverridden,
          entityType: "order",
          entityId: row.order_id,
          summary: `Tax changed on line ${v.lineNo} of order ${row.order_number ?? row.order_id}`,
          before: row.before,
          after: row.after,
          metadata: { line_no: v.lineNo, ...(v.reason ? { reason: v.reason } : {}) },
        });
        await saveTaxCodes(`order ${row.order_number ?? row.order_id}`);
      }
      return { orderId: row.order_id, replayed: row.replayed };
    });
    revalidateOrders();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "orders-tax-override");
  }
}

/** The item to put the code on. A line that is not in the catalog has none. */
async function savedLineItem(tx: DbTx, orderId: string, lineNo: number, taxCode: string) {
  const rows = await tx.execute<{ product_id: string | null }>(sql`
    select product_id from public.order_items where order_id = ${orderId}::uuid and line_no = ${lineNo}
  `);
  const productId = rows[0]?.product_id ?? null;
  if (!productId) throw Object.assign(new Error("the line has no item"), { code: "OM043", detail: "save_needs_item" });
  return { productId, taxCode, saveTaxCodeOnItem: true };
}

export type OrderTransportResult = { orderId: string; lineNo: number; replayed: boolean };

/**
 * Adds, changes or removes a service line (the default transport item unless another is chosen) on a saved order. The browser
 * sends the amount and maybe a tax code; the line is priced here and app.rpc_order_transport_set re-checks role, version,
 * invoice / courier state, rate and arithmetic, then works out the totals of the order.
 */
export async function setOrderTransportAction(input: z.input<typeof orderTransportSchema>): Promise<ActionResultWith<OrderTransportResult>> {
  const guard = await guardTenantAction("tax.override", "orders.transport");
  if (!guard.ok) return guard.failure;
  const parsed = orderTransportSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["tax.override"]);
      let change: Record<string, unknown> = { action: "remove", line_no: v.lineNo };
      let saveTaxCodes: (document: string) => Promise<void> = async () => undefined;
      if (v.action === "set" && v.amount !== undefined) {
        const productId = v.productId ?? (await transportItem(tx, v.orderId, v.lineNo));
        const tax = v.taxCode === undefined && v.lineNo !== null ? { mode: "keep" as const } : v.taxCode ? { mode: "override" as const, code: v.taxCode } : { mode: "auto" as const };
        saveTaxCodes = await prepareTaxCodeSaves(tx, guard.session.role, [{ productId, taxCode: v.taxCode, saveTaxCodeOnItem: v.saveTaxCodeOnItem }]);
        change = {
          action: "set",
          line_no: v.lineNo,
          product_id: productId,
          unit_price: v.amount,
          tax_mode: tax.mode,
          tax_code: tax.mode === "override" ? tax.code : null,
          reason: v.reason,
          priced: await priceServiceLine(tx, v.orderId, { lineNo: v.lineNo, productId, amount: v.amount, tax }),
        };
      }
      const rows = await tx.execute<{
        order_id: string;
        order_number: string | null;
        line_no: number;
        before: Record<string, unknown> | null;
        after: Record<string, unknown> | null;
        replayed: boolean;
      }>(sql`
        select * from app.rpc_order_transport_set(${v.orderId}::uuid, ${v.expectedUpdatedAt}::timestamptz,
          ${JSON.stringify(change)}::jsonb, ${v.idempotencyKey})
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_order_transport_set returned no row");
      if (!row.replayed) {
        const order = `order ${row.order_number ?? row.order_id}`;
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderTransportChanged,
          entityType: "order",
          entityId: row.order_id,
          summary: `Service charge ${v.action === "remove" ? "removed from" : v.lineNo === null ? "added to" : "changed on"} ${order}`,
          before: row.before,
          after: row.after,
          metadata: { line_no: row.line_no, ...(v.reason ? { reason: v.reason } : {}) },
        });
        await saveTaxCodes(order);
      }
      return { orderId: row.order_id, lineNo: row.line_no, replayed: row.replayed };
    });
    revalidateOrders();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "orders-transport");
  }
}

async function transportItem(tx: DbTx, orderId: string, lineNo: number | null): Promise<string> {
  if (lineNo === null) {
    const service = await loadDefaultTransport(tx);
    if (!service) throw Object.assign(new Error("no default transport item"), { code: "OM043", detail: "transport_not_configured" });
    return service.id;
  }
  const rows = await tx.execute<{ product_id: string | null }>(sql`
    select product_id from public.order_items where order_id = ${orderId}::uuid and line_no = ${lineNo}
  `);
  if (!rows[0]) throw Object.assign(new Error("order line not found"), { code: "OM002", detail: "line_no" });
  if (!rows[0].product_id) throw Object.assign(new Error("this line is not a service"), { code: "OM043", detail: "not_a_service" });
  return rows[0].product_id;
}

/** Takes an order off the "Check tax" list. Nothing is recalculated: only who checked it and when is written. */
export async function markOrderTaxCheckedAction(
  input: z.input<typeof orderTaxCheckedSchema>
): Promise<ActionResultWith<{ checked: number }>> {
  const guard = await guardTenantAction("tax.override", "orders.tax_check");
  if (!guard.ok) return guard.failure;
  const parsed = orderTaxCheckedSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["tax.override"]);
      const orders = await tx.execute<{ order_number: string | null }>(sql`
        select order_number from public.orders where id = ${v.orderId}::uuid and deleted_at is null
      `);
      if (!orders[0]) throw Object.assign(new Error("order not found"), { code: "OM002", detail: "order_id" });
      const ids = sql.join(v.noteIds.map((id) => sql`${id}::uuid`), sql`, `);
      // A second click, or a colleague who was faster, finds nothing left to mark.
      const checked = await tx.execute<{ line_no: number; kind: string; tax_code: string; rate_used: string }>(sql`
        update public.document_tax_notes set reviewed_by = app.current_app_user_id(), reviewed_at = now()
        where order_id = ${v.orderId}::uuid and id in (${ids}) and kind = 'fallback' and reviewed_at is null
        returning line_no, kind, tax_code, rate_used::text as rate_used
      `);
      if (checked.length > 0) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderTaxChecked,
          entityType: "order",
          entityId: v.orderId,
          summary: `Tax checked on order ${orders[0].order_number ?? v.orderId}`,
          metadata: { tax_notes: [...checked].sort((a, b) => a.line_no - b.line_no) },
        });
      }
      return { checked: checked.length };
    });
    revalidatePath("/orders");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "orders-tax-check");
  }
}

/** Manually (re)queue a marketplace order job (fulfilment push, invoice / credit-note fetch). */
export async function queueOrderSyncJobAction(
  input: z.input<typeof orderSyncJobSchema>
): Promise<ActionResultWith<{ jobId: string | null }>> {
  const guard = await guardTenantAction("orders.manage", "orders.sync.enqueue");
  if (!guard.ok) return guard.failure;
  const parsed = orderSyncJobSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ job_id: string | null }>(sql`
        select app.rpc_sync_enqueue_order_job(${v.jobType}, ${v.orderId}::uuid, ${v.idempotencyKey}) as job_id
      `);
      const jobId = rows[0]?.job_id ?? null;
      await logAction(tx, {
        action: AUDIT_ACTIONS.orderSyncQueued,
        entityType: "order",
        entityId: v.orderId,
        summary: `Queued ${v.jobType}`,
        metadata: { job_type: v.jobType, job_id: jobId, deduplicated: jobId === null },
      });
      return { jobId };
    });
    revalidatePath("/orders");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "orders-sync-enqueue");
  }
}

/** Pull new marketplace orders / credit notes for one connection now (instead of waiting for the poll). */
export async function fetchChannelOrdersAction(
  input: z.input<typeof channelFetchSchema>
): Promise<ActionResultWith<{ jobId: string; replayed: boolean }>> {
  const guard = await guardTenantAction("orders.manage", "orders.sync.fetch");
  if (!guard.ok) return guard.failure;
  const parsed = channelFetchSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ job_id: string; replayed: boolean }>(sql`
        select * from app.rpc_sync_enqueue(${v.jobType}, ${v.connectionId}::uuid, null::uuid, ${v.idempotencyKey})
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_sync_enqueue returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderSyncQueued,
          entityType: "channel_connection",
          entityId: v.connectionId,
          summary: `Queued ${v.jobType}`,
          metadata: { job_type: v.jobType, job_id: row.job_id },
        });
      }
      return { jobId: row.job_id, replayed: row.replayed };
    });
    revalidatePath("/orders");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "orders-sync-fetch");
  }
}

const emptyToNull = (value: unknown) => (value === "" || value === undefined ? null : value);

const previewSchema = z
  .object({
    surface: z.enum(["pos", "order"]),
    registerId: z.preprocess(emptyToNull, z.guid().nullable()),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
    taxProfileId: z.preprocess(emptyToNull, z.guid().nullable()),
    b2bAccountId: z.preprocess(emptyToNull, z.guid().nullable()),
    placeOfSupply: z.preprocess(
      emptyToNull,
      z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{1,10}$/).nullable()
    ),
    reverseCharge: z.boolean().default(false),
    lines: z.array(documentLineSchema).min(1).max(200),
  })
  .superRefine((v, ctx) => {
    if (v.surface === "pos" && !v.registerId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["registerId"], message: "required" });
    }
  });

export type PreviewDocumentResult = {
  currency: string;
  subtotal: string;
  discountTotal: string;
  taxTotal: string;
  roundingAdjustment: string;
  grandTotal: string;
  breakdown: { code: string; rate: string; amount: string }[];
  lines: {
    quantity: string;
    unitPrice: string;
    discount: string;
    taxCode: string | null;
    taxRate: string;
    /** The product's code has no rate, so the default rate is used. */
    taxFallback: boolean;
    taxAmount: string;
    lineTotal: string;
  }[];
};

/**
 * Live TaxEngine preview. Reads catalog prices and the tenant tax profile inside the session
 * transaction and returns totals only — nothing is written and cost is never included.
 */
export async function previewDocumentAction(
  input: z.input<typeof previewSchema>
): Promise<ActionResultWith<PreviewDocumentResult>> {
  const parsed = previewSchema.safeParse(input);
  const permission: Permission = parsed.success && parsed.data.surface === "pos" ? "pos.sell" : "orders.manage";
  const guard = await guardTenantAction(permission, "orders.preview");
  if (!guard.ok) return guard.failure;
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const allowPriceOverride = v.surface === "order" || can(guard.session.role, "pos.override_price");
  try {
    const data = await withTenant(async (tx) => {
      const buyer: BuyerContext | null = v.b2bAccountId ? await loadB2bBuyer(tx, v.b2bAccountId) : null;
      let currency = v.currency ?? buyer?.currency ?? null;
      if (v.surface === "pos") {
        if (!v.registerId) {
          throw Object.assign(new Error("no open POS session"), { code: "OM048", detail: "session_closed" });
        }
        currency = await openSessionCurrency(tx, v.registerId);
        if (!currency) {
          throw Object.assign(new Error("no open POS session"), { code: "OM048", detail: "session_closed" });
        }
      }
      currency = currency ?? (await tenantBaseCurrency(tx));
      const priced = await priceForDocument(tx, {
        taxProfileId: v.taxProfileId,
        currency,
        lines: v.lines,
        placeOfSupply: v.placeOfSupply ?? buyer?.placeOfSupply ?? null,
        buyerCountry: buyer?.countryCode ?? null,
        buyerTaxId: buyer?.taxId ?? null,
        reverseCharge: v.reverseCharge,
        taxExempt: buyer?.taxExempt ?? false,
        cashRounding: v.surface === "pos",
        allowPriceOverride,
        allowTaxOverride: can(guard.session.role, "tax.override"),
      });
      return {
        currency,
        subtotal: priced.totals.subtotal,
        discountTotal: priced.totals.discount_total,
        taxTotal: priced.totals.tax_total,
        roundingAdjustment: priced.totals.rounding_adjustment,
        grandTotal: priced.totals.grand_total,
        breakdown: priced.breakdown.map((row) => ({ code: row.code, rate: row.rate, amount: row.amount })),
        lines: priced.lines.map((line) => ({
          quantity: line.quantity,
          unitPrice: line.unit_price,
          discount: line.discount,
          taxCode: line.tax_code,
          taxRate: line.tax_rate,
          taxFallback: line.tax_note?.kind === "fallback",
          taxAmount: line.tax_amount,
          lineTotal: line.line_total,
        })),
      };
    });
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "orders-preview");
  }
}

/**
 * Gives an order's held batches back and holds the first-expiring unexpired ones instead: the way out when a held batch
 * expired before dispatch (`insufficient_unexpired_stock`, detail `reserved_batch_expired`).
 */
export async function reallocateOrderBatchesAction(
  input: z.input<typeof orderReallocateSchema>
): Promise<ActionResultWith<{ orderId: string; replayed: boolean }>> {
  const guard = await guardTenantAction("orders.manage", "orders.batches.reallocate");
  if (!guard.ok) return guard.failure;
  const parsed = orderReallocateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, ["tenant_admin", "operations_manager"]);
      const rows = await tx.execute<{ r: unknown }>(
        sql`select app.rpc_order_reallocate_batches(${v.orderId}::uuid, ${v.expectedUpdatedAt}::timestamptz, ${v.idempotencyKey}) as r`
      );
      const r = rpcDto<{ orderId: string; status: string; replayed: boolean }>(rows[0]?.r, "rpc_order_reallocate_batches");
      if (!r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.orderBatchesReallocated,
          entityType: "order",
          entityId: r.orderId,
          summary: "Order batches reallocated (first expiry first)",
          metadata: { status: r.status },
        });
      }
      return { orderId: r.orderId, replayed: r.replayed };
    });
    revalidateOrders();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "order-reallocate-batches");
  }
}
