import "server-only";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { idempotencyKeySchema } from "@/lib/catalog/schemas";
import { claimPaymentReminders, finishPaymentReminder, type ClaimedPaymentReminder } from "@/lib/db/sync-worker";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { sendEmail } from "@/lib/email/resend";
import type { FilterInput } from "@/lib/filter-input";
import { withOrdersRead } from "@/lib/orders/queries";
import type { Page } from "@/lib/procurement/dto";
import messages from "@/messages/en.json";

import { reminderMessage, type ReminderFacts } from "./reminder-copy";

export const REMINDER_CHANNELS = ["email", "whatsapp_link"] as const;
export type ReminderChannel = (typeof REMINDER_CHANNELS)[number];
/** Same rule as app.reminder_recent(). */
export const REMINDER_COOLDOWN_DAYS = 3;

export const reminderSendSchema = z
  .object({
    invoiceId: z.guid(),
    channel: z.enum(REMINDER_CHANNELS),
    idempotencyKey: idempotencyKeySchema.refine((v) => v.length <= 100, "key_too_long"),
  })
  .strict();
export const reminderFiltersSchema = z.object({
  q: z.string().trim().max(120).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(10_000).default(1).catch(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25).catch(25),
});

export type OverdueInvoiceItem = {
  invoiceId: string;
  invoiceNumber: string;
  buyerName: string | null;
  buyerEmail: string | null;
  buyerPhone: string | null;
  currency: string;
  balanceDue: string;
  dueDate: string;
  daysOverdue: number;
  /** E-mails only; WhatsApp links have no cooldown because a person sends them. */
  lastEmailAt: string | null;
  /** Set while the cooldown runs. */
  nextEmailAt: string | null;
  emailsSent: number;
};

/** ERP tax invoices past their due date with money still open, longest overdue first. */
export async function listOverdueInvoicesForReminder(filters: FilterInput<typeof reminderFiltersSchema> = {}): Promise<Page<OverdueInvoiceItem>> {
  const f = reminderFiltersSchema.parse(filters);
  const like = `%${(f.q ?? "").replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return withOrdersRead("invoices.remind", async (tx) => {
    const rows = await tx.execute<{
      id: string; invoice_number: string; buyer_name: string | null; buyer_email: string | null; buyer_phone: string | null; currency: string; balance: string;
      due_date: string; overdue: number; last_email: DbTimestamp | null; next_email: DbTimestamp | null; sent: number; total_rows: string;
    }>(sql`
      select i.id, i.invoice_number, i.buyer->>'name' as buyer_name, nullif(btrim(i.buyer->>'email'), '') as buyer_email, nullif(btrim(i.buyer->>'phone'), '') as buyer_phone,
        i.currency::text as currency, i.balance_due::text as balance, i.due_date::text as due_date, (d.today - i.due_date)::int as overdue, m.last_email,
        case when m.last_email > now() - make_interval(days => ${REMINDER_COOLDOWN_DAYS}::int) then m.last_email + make_interval(days => ${REMINDER_COOLDOWN_DAYS}::int) end as next_email,
        coalesce(m.sent, 0)::int as sent, count(*) over () as total_rows
      from public.invoices i
      cross join (select app.tenant_today(app.current_tenant_id()) as today) d
      left join lateral (
        select max(r.sent_at) as last_email, count(*) as sent from public.invoice_payment_reminders r
        where r.tenant_id = i.tenant_id and r.invoice_id = i.id and r.channel = 'email' and r.status <> 'failed') m on true
      where i.deleted_at is null and i.source = 'erp' and i.invoice_type = 'tax_invoice' and i.status in ('issued', 'partially_paid') and i.balance_due > 0
        and i.due_date < d.today
        ${f.q ? sql`and (i.invoice_number ilike ${like} or i.buyer->>'name' ilike ${like})` : sql``}
      order by i.due_date, i.id limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    return {
      rows: rows.map((r) => ({
        invoiceId: r.id, invoiceNumber: r.invoice_number, buyerName: r.buyer_name, buyerEmail: r.buyer_email, buyerPhone: r.buyer_phone, currency: r.currency,
        balanceDue: r.balance, dueDate: r.due_date, daysOverdue: r.overdue, lastEmailAt: r.last_email === null ? null : toIso(r.last_email),
        nextEmailAt: r.next_email === null ? null : toIso(r.next_email), emailsSent: r.sent,
      })),
      totalRows: Number(rows[0]?.total_rows ?? 0), page: f.page, pageSize: f.pageSize,
    };
  });
}

/** What the reminder functions of migration 038 return (camelized by rpcDto). */
export type ReminderPayload = ReminderFacts & {
  reminderId: string;
  invoiceId: string;
  buyerEmail: string | null;
  buyerPhone: string | null;
  buyerCountry: string | null;
  /** A demo workspace: nothing leaves for real. */
  sandbox: boolean;
};
export type ReminderDelivery = { status: "sent" | "stubbed" | "failed"; messageId: string | null; error: string | null };

export const reminderText = (p: ReminderFacts) => reminderMessage(messages.paymentReminder, p);

/** Never throws. The key depends on the text, so a repeat of the same reminder is dropped by Resend. */
export async function deliverReminderEmail(p: ReminderPayload): Promise<ReminderDelivery> {
  if (!p.buyerEmail) return { status: "failed", messageId: null, error: "no_buyer_email" };
  if (p.sandbox) return { status: "stubbed", messageId: null, error: "sandbox" };
  const { subject, text } = reminderText(p);
  const digest = createHash("sha256").update(`${p.buyerEmail}\n${subject}\n${text}`).digest("hex").slice(0, 24);
  const result = await sendEmail({ kind: "invoice.payment_reminder", to: p.buyerEmail, subject, text, idempotencyKey: `payment-reminder-${p.invoiceId}-${digest}` });
  if (result.status === "sent") return { status: "sent", messageId: result.id, error: null };
  return { status: result.status === "skipped" ? "stubbed" : "failed", messageId: null, error: result.reason };
}

export type ReminderRunSummary = { claimed: number; sent: number; stubbed: number; failed: number };

/**
 * Cron only. Postgres picks what is due (opt-in, quiet hours, cooldown, daily caps) and reserves it before anything is
 * sent, so two runs or a crash can never send the same reminder twice.
 */
export async function runPaymentReminders(limit: number): Promise<ReminderRunSummary> {
  const jobs: ClaimedPaymentReminder[] = await claimPaymentReminders(limit);
  const summary: ReminderRunSummary = { claimed: jobs.length, sent: 0, stubbed: 0, failed: 0 };
  for (const job of jobs) {
    const delivery = await deliverReminderEmail(job);
    summary[delivery.status] += 1;
    try {
      await finishPaymentReminder(job.reminderId, delivery);
    } catch (err) {
      // It stays reserved, which keeps the cooldown: better one reminder too few than two.
      console.error(`[payment-reminders] reminder ${job.reminderId} could not be finished`, err instanceof Error ? err.name : typeof err);
    }
  }
  return summary;
}
