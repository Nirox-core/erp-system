"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { requireRoleLocked } from "@/lib/catalog/action-helpers";
import { toRpcBatches } from "@/lib/catalog/schemas";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionResult, ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import type { BuyingListDraftResult } from "@/lib/inventory/dto";
import { loadBuyingList } from "@/lib/inventory/queries";
import { buyingListDraftSchema } from "@/lib/inventory/schemas";
import { invalid, phase8Failure } from "@/lib/procurement/action-helpers";
import { parseUnits } from "@/lib/money/decimal";
import type { GoodsReceiptResult } from "@/lib/procurement/dto";
import {
  goodsReceiptSchema,
  purchaseOrderSaveSchema,
  purchaseOrderTransitionSchema,
  supplierDeleteSchema,
  supplierPaymentSchema,
  supplierPaymentVoidSchema,
  supplierSaveSchema,
} from "@/lib/procurement/schemas";

/**
 * Procurement actions. Guard (session + RBAC) -> Zod -> tenant transaction: one ledger_writer RPC,
 * which re-reads the role under lock and computes every amount, plus one action-log row. A replayed
 * idempotency key returns the first result and logs nothing.
 */
function refresh(...paths: string[]): void {
  revalidatePath("/procurement", "layout");
  for (const path of paths) revalidatePath(path);
}

async function supplierSnapshot(tx: DbTx, id: string): Promise<Record<string, unknown> | null> {
  const rows = await tx.execute<Record<string, unknown>>(sql`
    select s.name, s.currency::text as currency, coalesce(s.tax_id, '') as tax_id, s.payment_terms_days, s.lead_time_days,
      (select count(*)::int from public.supplier_products sp where sp.supplier_id = s.id) as product_count
    from public.suppliers s where s.id = ${id}::uuid`);
  return rows[0] ?? null;
}

export async function saveSupplierAction(input: z.input<typeof supplierSaveSchema>): Promise<ActionResultWith<{ supplierId: string }>> {
  const guard = await guardTenantAction("procurement.manage", "procurement.supplier.save");
  if (!guard.ok) return guard.failure;
  const parsed = supplierSaveSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const payload = {
    name: v.name, currency: v.currency, tax_id: v.taxId, payment_terms_days: v.paymentTermsDays, lead_time_days: v.leadTimeDays, notes: v.notes,
    contact: Object.fromEntries(Object.entries(v.contact).filter(([, value]) => value)),
    ...(v.products && {
      products: v.products.map((p) => ({
        product_id: p.productId, supplier_sku: p.supplierSku ?? null, default_price: p.defaultPrice ?? null, lead_time_days: p.leadTimeDays ?? null,
        is_preferred: p.isPreferred,
      })),
    }),
  };
  try {
    const supplierId = await withTenant(async (tx) => {
      const before = v.supplierId ? await supplierSnapshot(tx, v.supplierId) : null;
      const rows = await tx.execute<{ r: { supplier_id: string } }>(
        sql`select app.rpc_supplier_save(${JSON.stringify(payload)}::jsonb, ${v.supplierId ?? null}::uuid, ${v.expectedUpdatedAt ?? null}::timestamptz) as r`
      );
      const id = rows[0]?.r.supplier_id;
      if (!id) throw new Error("rpc_supplier_save returned no id");
      await logAction(tx, {
        action: v.supplierId ? AUDIT_ACTIONS.supplierUpdated : AUDIT_ACTIONS.supplierCreated,
        entityType: "supplier",
        entityId: id,
        summary: `${v.supplierId ? "Updated" : "Created"} supplier ${v.name}`,
        before,
        after: await supplierSnapshot(tx, id),
        metadata: { products_replaced: Boolean(v.products) },
      });
      return id;
    });
    refresh();
    return { ok: true, data: { supplierId } };
  } catch (err) {
    return phase8Failure(err, "procurement.supplier.save");
  }
}

export async function deleteSupplierAction(input: z.input<typeof supplierDeleteSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("procurement.manage", "procurement.supplier.delete");
  if (!guard.ok) return guard.failure;
  const parsed = supplierDeleteSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { supplierId, expectedUpdatedAt } = parsed.data;
  try {
    await withTenant(async (tx) => {
      const before = await supplierSnapshot(tx, supplierId);
      await tx.execute(sql`select app.rpc_supplier_delete(${supplierId}::uuid, ${expectedUpdatedAt}::timestamptz)`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.supplierDeleted, entityType: "supplier", entityId: supplierId, summary: `Deleted supplier ${String(before?.name ?? "")}`.trim(),
        before, after: null,
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return phase8Failure(err, "procurement.supplier.delete");
  }
}

type PoSaveResult = { purchaseOrderId: string; poNumber: string; total: string; currency: string; exchangeRate: string; replayed: boolean };

export async function savePurchaseOrderAction(input: z.input<typeof purchaseOrderSaveSchema>): Promise<ActionResultWith<PoSaveResult>> {
  const guard = await guardTenantAction("procurement.manage", "procurement.po.save");
  if (!guard.ok) return guard.failure;
  const parsed = purchaseOrderSaveSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const payload = {
    supplier_id: v.supplierId, warehouse_id: v.warehouseId, currency: v.currency, exchange_rate: v.exchangeRate ?? null, shipping_total: v.shippingTotal,
    expected_at: v.expectedAt ?? null, notes: v.notes,
    lines: v.lines.map((l) => ({ product_id: l.productId, supplier_sku: l.supplierSku ?? null, quantity: l.quantity, unit_price: l.unitPrice, tax_rate: l.taxRate })),
  };
  try {
    const data = await withTenant(async (tx) => {
      const before = v.purchaseOrderId
        ? (await tx.execute<Record<string, unknown>>(
            sql`select total::text as total, currency::text as currency, exchange_rate::text as exchange_rate from public.purchase_orders where id = ${v.purchaseOrderId}::uuid`
          ))[0] ?? null
        : null;
      const rows = await tx.execute<{ r: unknown }>(sql`
        select app.rpc_po_save(${JSON.stringify(payload)}::jsonb, ${v.purchaseOrderId ?? null}::uuid, ${v.expectedUpdatedAt ?? null}::timestamptz,
          ${v.purchaseOrderId ? null : v.idempotencyKey ?? null}) as r`);
      const res = rpcDto<PoSaveResult>(rows[0]?.r, "rpc_po_save");
      if (!res.replayed) {
        await logAction(tx, {
          action: v.purchaseOrderId ? AUDIT_ACTIONS.purchaseOrderUpdated : AUDIT_ACTIONS.purchaseOrderCreated,
          entityType: "purchase_order",
          entityId: res.purchaseOrderId,
          summary: `${v.purchaseOrderId ? "Updated" : "Created"} purchase order ${res.poNumber}`,
          before,
          after: { total: res.total, currency: res.currency, exchange_rate: res.exchangeRate },
          metadata: { po_number: res.poNumber, line_count: v.lines.length },
        });
      }
      return res;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "procurement.po.save");
  }
}

const TRANSITION_AUDIT = {
  send: AUDIT_ACTIONS.purchaseOrderSent,
  cancel: AUDIT_ACTIONS.purchaseOrderCancelled,
  delete: AUDIT_ACTIONS.purchaseOrderDeleted,
} as const;

export async function transitionPurchaseOrderAction(
  input: z.input<typeof purchaseOrderTransitionSchema>
): Promise<ActionResultWith<{ purchaseOrderId: string; poNumber: string; oldStatus: string; status: string }>> {
  const guard = await guardTenantAction("procurement.manage", "procurement.po.transition");
  if (!guard.ok) return guard.failure;
  const parsed = purchaseOrderTransitionSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: unknown }>(
        sql`select app.rpc_po_transition(${v.purchaseOrderId}::uuid, ${v.action}, ${v.reason}, ${v.expectedUpdatedAt}::timestamptz) as r`
      );
      const res = rpcDto<{ purchaseOrderId: string; poNumber: string; oldStatus: string; status: string }>(rows[0]?.r, "rpc_po_transition");
      await logAction(tx, {
        action: TRANSITION_AUDIT[v.action], entityType: "purchase_order", entityId: v.purchaseOrderId, summary: `Purchase order ${res.poNumber}: ${res.oldStatus} to ${res.status}`,
        before: { status: res.oldStatus }, after: { status: res.status }, metadata: { po_number: res.poNumber, ...(v.reason && { reason: v.reason }) },
      });
      return res;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "procurement.po.transition");
  }
}

/** Physical receipt. The result, the action log and every error are free of prices and costs. */
export async function receivePurchaseOrderAction(input: z.input<typeof goodsReceiptSchema>): Promise<ActionResultWith<GoodsReceiptResult>> {
  const guard = await guardTenantAction("procurement.receive", "procurement.po.receive");
  if (!guard.ok) return guard.failure;
  const parsed = goodsReceiptSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const lines = v.lines.map((l) => {
    const batches = toRpcBatches(l.batches);
    return { item_id: l.itemId, quantity: l.quantity, ...(batches && { batches }) };
  });
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: unknown }>(sql`
        select app.rpc_po_receive(${v.purchaseOrderId}::uuid, ${JSON.stringify(lines)}::jsonb, ${v.warehouseId ?? null}::uuid, ${v.reference}, ${v.notes},
          ${v.idempotencyKey}) as r`);
      const res = rpcDto<GoodsReceiptResult>(rows[0]?.r, "rpc_po_receive");
      if (!res.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.purchaseOrderReceived, entityType: "purchase_order", entityId: res.purchaseOrderId,
          summary: `Received ${res.receiptNumber} for ${res.poNumber}`,
          after: { status: res.status },
          metadata: {
            po_number: res.poNumber, receipt_id: res.receiptId, receipt_number: res.receiptNumber, warehouse_id: res.warehouseId, line_count: res.lines.length,
            lines: res.lines.slice(0, 50).map((l) => ({ sku: l.sku, quantity: l.quantity, remaining: l.remaining })),
            batches: lines.filter((l) => l.batches).slice(0, 50).map((l) => ({ item_id: l.item_id, batches: l.batches })),
          },
        });
      }
      return res;
    });
    refresh("/inventory", "/catalog", "/dashboard");
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "procurement.po.receive");
  }
}

type PaymentResult = { paymentId: string; purchaseOrderId: string; poNumber: string; amount: string; currency: string; balanceDue: string; replayed: boolean };

export async function recordSupplierPaymentAction(input: z.input<typeof supplierPaymentSchema>): Promise<ActionResultWith<PaymentResult>> {
  const guard = await guardTenantAction("procurement.pay", "procurement.payment.record");
  if (!guard.ok) return guard.failure;
  const parsed = supplierPaymentSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const payload = {
    purchase_order_id: v.purchaseOrderId, amount: v.amount, exchange_rate: v.exchangeRate ?? null, method: v.method, reference: v.reference, notes: v.notes,
    paid_at: v.paidAt,
  };
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_supplier_payment(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey}) as r`);
      const res = rpcDto<PaymentResult>(rows[0]?.r, "rpc_supplier_payment");
      if (!res.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.supplierPaymentRecorded, entityType: "supplier_payment", entityId: res.paymentId,
          summary: `Recorded ${res.currency} ${res.amount} paid for ${res.poNumber}`,
          after: { amount: res.amount, currency: res.currency, balance_due: res.balanceDue },
          metadata: { purchase_order_id: res.purchaseOrderId, po_number: res.poNumber, method: v.method, paid_at: v.paidAt },
        });
      }
      return res;
    });
    refresh();
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "procurement.payment.record");
  }
}

export async function voidSupplierPaymentAction(input: z.input<typeof supplierPaymentVoidSchema>): Promise<ActionResult> {
  const guard = await guardTenantAction("procurement.void_payment", "procurement.payment.void");
  if (!guard.ok) return guard.failure;
  const parsed = supplierPaymentVoidSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const { paymentId, reason } = parsed.data;
  try {
    await withTenant(async (tx) => {
      const rows = await tx.execute<{ r: { purchase_order_id: string; amount: string; currency: string } }>(
        sql`select app.rpc_supplier_payment_void(${paymentId}::uuid, ${reason}) as r`
      );
      const r = rows[0]?.r;
      if (!r) throw new Error("rpc_supplier_payment_void returned no result");
      await logAction(tx, {
        action: AUDIT_ACTIONS.supplierPaymentVoided, entityType: "supplier_payment", entityId: paymentId, summary: `Voided supplier payment of ${r.currency} ${r.amount}`,
        before: { status: "recorded" }, after: { status: "void" }, metadata: { purchase_order_id: r.purchase_order_id, amount: r.amount, currency: r.currency, reason },
      });
    });
    refresh();
    return { ok: true };
  } catch (err) {
    return phase8Failure(err, "procurement.payment.void");
  }
}

/**
 * One-click draft from the buying list; never sent to the supplier by itself. The list is read again under a workspace lock,
 * so two people drafting the same group cannot both succeed: the second gets `stale` (detail `buying_list_changed`).
 */
export async function createDraftPoFromBuyingListAction(input: z.input<typeof buyingListDraftSchema>): Promise<ActionResultWith<BuyingListDraftResult>> {
  const guard = await guardTenantAction("procurement.manage", "procurement.buying_list.draft");
  if (!guard.ok) return guard.failure;
  const parsed = buyingListDraftSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error);
  const v = parsed.data;
  const payload = {
    supplier_id: v.supplierId, warehouse_id: v.warehouseId, notes: v.notes,
    lines: v.lines.map((l) => ({ product_id: l.productId, quantity: l.quantity, ...(l.unitPrice && { unit_price: l.unitPrice }) })),
  };
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, ["tenant_admin", "operations_manager"]);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('buying_list:' || app.current_tenant_id()::text, 0))`);
      const list = await loadBuyingList(tx, v.warehouseId, false);
      const suggested = new Map([...list.buyWhenOrdered, ...list.keepInStock].flatMap((g) => g.lines.map((l) => [l.productId, parseUnits(l.suggestedQty)] as const)));
      // Part of it may have been drafted meanwhile: the line is still listed then, but for less.
      const onList = v.lines.every((l) => suggested.get(l.productId.toLowerCase()) === parseUnits(l.suggestedQty));
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_buying_list_draft_po(${JSON.stringify(payload)}::jsonb, ${onList}, ${v.idempotencyKey}) as r`);
      const res = rpcDto<BuyingListDraftResult>(rows[0]?.r, "rpc_buying_list_draft_po");
      if (!res.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.purchaseOrderCreated, entityType: "purchase_order", entityId: res.purchaseOrderId,
          summary: `Drafted purchase order ${res.poNumber} from the buying list`,
          after: { status: res.status, total: res.total, currency: res.currency },
          metadata: { po_number: res.poNumber, source: "buying_list", supplier_id: v.supplierId, warehouse_id: v.warehouseId, line_count: v.lines.length, unpriced_skus: res.unpricedSkus },
        });
      }
      const { purchaseOrderId, poNumber, status, total, currency, unpricedSkus, replayed } = res;
      return { purchaseOrderId, poNumber, status, total, currency, unpricedSkus, replayed };
    });
    refresh("/inventory");
    return { ok: true, data };
  } catch (err) {
    return phase8Failure(err, "procurement.buying_list.draft");
  }
}
