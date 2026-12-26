"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/rbac";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant } from "@/lib/db";
import { mapDbError, type ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { whatsappNumber, whatsappReminderUrl } from "@/lib/invoices/reminder-copy";
import { deliverReminderEmail, reminderSendSchema, reminderText, type ReminderChannel, type ReminderDelivery, type ReminderPayload } from "@/lib/invoices/reminders";
import { ordersFailure } from "@/lib/orders/action-helpers";

export type ReminderResult =
  /** stubbed = live e-mail is off in this environment: recorded, not delivered. */
  | { channel: "email"; status: "sent" | "stubbed"; replayed: boolean }
  /** The person opens the link and presses send in WhatsApp. `hasNumber` false = WhatsApp asks for the contact. */
  | { channel: "whatsapp_link"; status: "sent"; url: string; text: string; hasNumber: boolean; replayed: boolean };

type Begun = ReminderPayload & { replayed: boolean; status: "reserved" | "sent" | "stubbed" | "failed" };

/**
 * One payment reminder for one overdue invoice. The reminder is reserved and committed before the e-mail leaves, so the
 * cooldown holds even when this process dies in between; no database connection is held while Resend answers.
 */
export async function sendOverduePaymentReminderAction(
  invoiceId: string,
  channel: ReminderChannel,
  idempotencyKey: string
): Promise<ActionResultWith<ReminderResult>> {
  const guard = await guardTenantAction("invoices.remind", "invoices.payment_reminder");
  if (!guard.ok) return guard.failure;
  const parsed = reminderSendSchema.safeParse({ invoiceId, channel, idempotencyKey });
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const reminder = await withTenant(async (tx) => {
      await requireRoleLocked(tx, PERMISSIONS["invoices.remind"]);
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_payment_reminder_begin(${v.invoiceId}::uuid, ${v.channel}, ${v.idempotencyKey}) as r`);
      const r = rpcDto<Begun>(rows[0]?.r, "rpc_payment_reminder_begin");
      if (v.channel === "whatsapp_link" && !r.replayed) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.invoicePaymentReminder,
          entityType: "invoice",
          entityId: v.invoiceId,
          summary: `Payment reminder for ${r.invoiceNumber} prepared for WhatsApp`,
          metadata: { reminder_id: r.reminderId, channel: v.channel, delivery: "link", days_overdue: r.daysOverdue },
        });
      }
      return r;
    });
    if (v.channel === "whatsapp_link") {
      const { text } = reminderText(reminder);
      const number = whatsappNumber(reminder.buyerPhone, reminder.buyerCountry);
      refresh();
      return { ok: true, data: { channel: v.channel, status: "sent", url: whatsappReminderUrl(text, number), text, hasNumber: number !== null, replayed: reminder.replayed } };
    }
    // A repeat of a finished send reports its outcome; one whose outcome is unknown is sent again under the same Resend key.
    if (reminder.status !== "reserved") return outcome(reminder.status, true);
    const delivery = await deliverReminderEmail(reminder);
    await finish(v.invoiceId, reminder, delivery);
    refresh();
    return outcome(delivery.status, reminder.replayed);
  } catch (err) {
    return ordersFailure(err, "invoices-payment-reminder");
  }
}

function refresh(): void {
  revalidatePath("/invoices");
}

function outcome(status: ReminderDelivery["status"], replayed: boolean): ActionResultWith<ReminderResult> {
  if (status === "failed") return { ok: false, error: "reminder_unavailable", detail: "email_failed" };
  return { ok: true, data: { channel: "email", status, replayed } };
}

async function finish(invoiceId: string, r: Begun, d: ReminderDelivery): Promise<void> {
  try {
    await withTenant(async (tx) => {
      await tx.execute(sql`select app.rpc_payment_reminder_finish(${r.reminderId}::uuid, ${d.status}, ${d.messageId}, ${d.error})`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.invoicePaymentReminder,
        entityType: "invoice",
        entityId: invoiceId,
        summary: `Payment reminder for ${r.invoiceNumber} ${d.status === "failed" ? "could not be sent" : "e-mailed"}`,
        status: d.status === "failed" ? "failed" : "success",
        metadata: { reminder_id: r.reminderId, channel: "email", delivery: d.status, days_overdue: r.daysOverdue, ...(d.error && { reason: d.error }) },
      });
    });
  } catch (err) {
    // A double click: the other request finished and logged this same reminder first.
    if (r.replayed && mapDbError(err) === "not_found") return;
    throw err;
  }
}
