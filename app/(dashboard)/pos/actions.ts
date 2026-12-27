"use server";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { assertFresh, CATALOG_WRITERS, invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant } from "@/lib/db";
import type { ActionResultWith } from "@/lib/db/errors";
import { ordersFailure } from "@/lib/orders/action-helpers";
import { priceForDocument } from "@/lib/orders/pricing";
import { taxNotesForAudit, validateSplitPayments } from "@/lib/orders/pricing-core";
import { openSessionCurrency } from "@/lib/orders/queries";
import { prepareTaxCodeSaves } from "@/lib/orders/save-tax-codes";
import {
  posCheckoutSchema,
  posRegisterCreateSchema,
  posRegisterUpdateSchema,
  posSessionCloseSchema,
  posSessionOpenSchema,
} from "@/lib/orders/schemas";

function revalidatePos(): void {
  revalidatePath("/pos");
  revalidatePath("/orders");
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
}

export type PosCheckoutResult = {
  orderId: string;
  invoiceId: string;
  invoiceNumber: string;
  grandTotal: string;
  changeDue: string;
  replayed: boolean;
};

/**
 * One POS bill: price on the server (catalog price; overrides only with pos.override_price, except the price of a service),
 * pre-check split payments, then app.rpc_pos_checkout atomically creates the delivered order,
 * the `sale` stock legs, the POS-series tax invoice and one receipt per tender.
 * A retry of a finished sale is answered first: the register may have been closed since, or prices changed.
 */
export async function posCheckoutAction(
  input: z.input<typeof posCheckoutSchema>
): Promise<ActionResultWith<PosCheckoutResult>> {
  const guard = await guardTenantAction("pos.sell", "pos.checkout");
  if (!guard.ok) return guard.failure;
  const parsed = posCheckoutSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  const allowPriceOverride = can(guard.session.role, "pos.override_price");
  const clientHash = createHash("sha256").update(JSON.stringify(v)).digest("hex");
  try {
    const data = await withTenant(async (tx) => {
      const done = await tx.execute<{ order_id: string; invoice_id: string; invoice_number: string; grand_total: string; change_due: string }>(
        sql`select * from app.rpc_pos_checkout_replay(${v.idempotencyKey}, ${clientHash})`
      );
      if (done[0]) {
        return {
          orderId: done[0].order_id,
          invoiceId: done[0].invoice_id,
          invoiceNumber: done[0].invoice_number,
          grandTotal: String(done[0].grand_total),
          changeDue: String(done[0].change_due),
          replayed: true,
        };
      }
      const currency = await openSessionCurrency(tx, v.registerId);
      if (!currency) {
        throw Object.assign(new Error("no open POS session"), { code: "OM048", detail: "session_closed" });
      }
      // Only price-override roles may move the sale to another tax jurisdiction.
      const placeOfSupply = allowPriceOverride ? v.placeOfSupply : null;
      const priced = await priceForDocument(tx, {
        taxProfileId: null,
        currency,
        lines: v.lines,
        placeOfSupply,
        buyerCountry: null,
        buyerTaxId: v.customer.taxId,
        reverseCharge: false,
        taxExempt: false,
        cashRounding: true,
        allowPriceOverride,
        allowTaxOverride: can(guard.session.role, "tax.override"),
      });
      validateSplitPayments(priced.totals.grand_total, v.payments, currency);
      const payload = {
        register_id: v.registerId,
        client_hash: clientHash,
        tax_profile_id: priced.taxProfileId,
        place_of_supply: placeOfSupply,
        supply_type: priced.supplyType,
        customer: {
          name: v.customer.name,
          phone: v.customer.phone,
          email: v.customer.email,
          tax_id: v.customer.taxId,
        },
        notes: v.notes,
        lines: priced.lines,
        totals: priced.totals,
        payments: v.payments.map((p) => ({
          method: p.method,
          amount: p.amount,
          ...(p.tendered !== undefined ? { tendered: p.tendered } : {}),
          reference: p.reference,
        })),
      };
      const saveTaxCodes = await prepareTaxCodeSaves(tx, guard.session.role, v.lines);
      const rows = await tx.execute<{
        order_id: string;
        invoice_id: string;
        invoice_number: string;
        grand_total: string;
        change_due: string;
        replayed: boolean;
      }>(sql`select * from app.rpc_pos_checkout(${JSON.stringify(payload)}::jsonb, ${v.idempotencyKey})`);
      const row = rows[0];
      if (!row) throw new Error("rpc_pos_checkout returned no row");
      if (!row.replayed) {
        const taxNotes = taxNotesForAudit(priced.lines);
        await logAction(tx, {
          action: AUDIT_ACTIONS.posCheckout,
          entityType: "invoice",
          entityId: row.invoice_id,
          summary: `POS bill ${row.invoice_number}`,
          metadata: {
            order_id: row.order_id,
            invoice_number: row.invoice_number,
            register_id: v.registerId,
            currency,
            grand_total: String(row.grand_total),
            payment_methods: v.payments.map((p) => p.method),
            price_override_allowed: allowPriceOverride,
            ...(taxNotes.length ? { tax_notes: taxNotes } : {}),
          },
        });
        await saveTaxCodes(`POS bill ${row.invoice_number}`);
      }
      return {
        orderId: row.order_id,
        invoiceId: row.invoice_id,
        invoiceNumber: row.invoice_number,
        grandTotal: String(row.grand_total),
        changeDue: String(row.change_due),
        replayed: row.replayed,
      };
    });
    revalidatePos();
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "pos-checkout");
  }
}

export async function openPosSessionAction(
  input: z.input<typeof posSessionOpenSchema>
): Promise<ActionResultWith<{ sessionId: string; replayed: boolean }>> {
  const guard = await guardTenantAction("pos.sell", "pos.session.open");
  if (!guard.ok) return guard.failure;
  const parsed = posSessionOpenSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{ session_id: string; replayed: boolean }>(sql`
        select * from app.rpc_pos_session_open(${v.registerId}::uuid, ${v.openingFloat}::numeric, ${v.idempotencyKey})
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_pos_session_open returned no row");
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.posSessionOpened,
          entityType: "pos_session",
          entityId: row.session_id,
          summary: "POS session opened",
          metadata: { register_id: v.registerId, opening_float: v.openingFloat },
        });
      }
      return { sessionId: row.session_id, replayed: row.replayed };
    });
    revalidatePath("/pos");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "pos-session-open");
  }
}

export type PosSessionCloseResult = {
  sessionId: string;
  expectedCash: string;
  countedCash: string;
  variance: string;
  replayed: boolean;
};

export async function closePosSessionAction(
  input: z.input<typeof posSessionCloseSchema>
): Promise<ActionResultWith<PosSessionCloseResult>> {
  const guard = await guardTenantAction("pos.sell", "pos.session.close");
  if (!guard.ok) return guard.failure;
  const parsed = posSessionCloseSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      const rows = await tx.execute<{
        session_id: string;
        expected_cash: string;
        counted_cash: string;
        variance: string;
        replayed: boolean;
      }>(sql`
        select * from app.rpc_pos_session_close(${v.sessionId}::uuid, ${v.countedCash}::numeric, ${v.notes}, ${v.idempotencyKey})
      `);
      const row = rows[0];
      if (!row) throw new Error("rpc_pos_session_close returned no row");
      const result = {
        sessionId: row.session_id,
        expectedCash: String(row.expected_cash),
        countedCash: String(row.counted_cash),
        variance: String(row.variance),
        replayed: row.replayed,
      };
      if (!row.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.posSessionClosed,
          entityType: "pos_session",
          entityId: row.session_id,
          summary: `POS session closed (variance ${result.variance})`,
          metadata: { expected_cash: result.expectedCash, counted_cash: result.countedCash, variance: result.variance },
        });
      }
      return result;
    });
    revalidatePath("/pos");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "pos-session-close");
  }
}

export async function createPosRegisterAction(
  input: z.input<typeof posRegisterCreateSchema>
): Promise<ActionResultWith<{ registerId: string }>> {
  const guard = await guardTenantAction("pos.registers", "pos.register.create");
  if (!guard.ok) return guard.failure;
  const parsed = posRegisterCreateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      // tenant_id from the verified request context; the pos_registers quota trigger runs after the guard.
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.pos_registers (tenant_id, warehouse_id, code, name)
        values (app.current_tenant_id(), ${v.warehouseId}::uuid, ${v.code}, ${v.name})
        returning id
      `);
      const id = rows[0]?.id;
      if (!id) throw new Error("pos_registers insert returned no row");
      await logAction(tx, {
        action: AUDIT_ACTIONS.posRegisterCreated,
        entityType: "pos_register",
        entityId: id,
        summary: `POS register ${v.code} created`,
        after: { code: v.code, name: v.name, warehouse_id: v.warehouseId },
      });
      return { registerId: id };
    });
    revalidatePath("/pos");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "pos-register-create");
  }
}

export async function updatePosRegisterAction(
  input: z.input<typeof posRegisterUpdateSchema>
): Promise<ActionResultWith<{ registerId: string }>> {
  const guard = await guardTenantAction("pos.registers", "pos.register.update");
  if (!guard.ok) return guard.failure;
  const parsed = posRegisterUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const data = await withTenant(async (tx) => {
      await requireRoleLocked(tx, CATALOG_WRITERS);
      const current = await tx.execute<{ name: string; is_active: boolean; updated_at: string }>(sql`
        select name, is_active, updated_at from public.pos_registers where id = ${v.registerId}::uuid for update
      `);
      const before = current[0];
      if (!before) throw Object.assign(new Error("register not found"), { code: "OM002" });
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      await tx.execute(sql`
        update public.pos_registers set name = ${v.name}, is_active = ${v.isActive}
        where id = ${v.registerId}::uuid
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.posRegisterUpdated,
        entityType: "pos_register",
        entityId: v.registerId,
        summary: "POS register updated",
        before: { name: before.name, is_active: before.is_active },
        after: { name: v.name, is_active: v.isActive },
      });
      return { registerId: v.registerId };
    });
    revalidatePath("/pos");
    return { ok: true, data };
  } catch (err) {
    return ordersFailure(err, "pos-register-update");
  }
}
