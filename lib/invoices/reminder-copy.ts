/**
 * Text of a payment reminder, for the e-mail and the WhatsApp link. Pure; the sentences come from messages/en.json
 * (paymentReminder) and nothing internal is ever put in.
 */
import { formatMoney } from "../documents/render.ts";

export type ReminderCopy = Record<
  "subject" | "greeting" | "greetingNoName" | "bodyOne" | "bodyMany" | "upi" | "alreadyPaid" | "contact" | "signature",
  string
>;
export type ReminderFacts = {
  invoiceNumber: string;
  dueDate: string;
  daysOverdue: number;
  balanceDue: string;
  currency: string;
  buyerName: string | null;
  sellerName: string;
  supportEmail: string | null;
  /** Set for INR invoices of a workspace with a UPI ID. */
  upiId: string | null;
};

/** Names are typed by people: no line breaks or control characters may shape the message. */
const oneLine = (v: string, max = 120) => Array.from(v.replace(/[\p{C}\s]+/gu, " ").trim()).slice(0, max).join("");

export function reminderMessage(copy: ReminderCopy, f: ReminderFacts): { subject: string; text: string } {
  const values: Record<string, string> = {
    number: f.invoiceNumber,
    seller: oneLine(f.sellerName),
    name: oneLine(f.buyerName ?? ""),
    dueDate: f.dueDate,
    days: String(f.daysOverdue),
    amount: formatMoney(f.balanceDue, f.currency),
    upiId: f.upiId ?? "",
    email: f.supportEmail ?? "",
  };
  const fill = (template: string) => template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);
  return {
    subject: fill(copy.subject),
    text: [
      fill(values.name ? copy.greeting : copy.greetingNoName),
      fill(f.daysOverdue === 1 ? copy.bodyOne : copy.bodyMany),
      f.upiId ? fill(copy.upi) : null,
      fill(copy.alreadyPaid),
      f.supportEmail ? fill(copy.contact) : null,
      fill(copy.signature),
    ].filter((line): line is string => line !== null).join("\n\n"),
  };
}

/** Digits for wa.me, or null when the number has no country code that can be told for sure. */
export function whatsappNumber(phone: string | null, country: string | null): string | null {
  const raw = phone?.trim() ?? "";
  const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+") || raw.startsWith("00")) {
    const full = raw.startsWith("+") ? digits : digits.slice(2);
    return /^[1-9]\d{7,14}$/.test(full) ? full : null;
  }
  if (country === "IN") {
    const local = digits.replace(/^0/, "");
    if (/^[6-9]\d{9}$/.test(local)) return `91${local}`;
    if (/^91[6-9]\d{9}$/.test(digits)) return digits;
  }
  return null;
}

/** Without a number WhatsApp asks which contact to send the text to. */
export function whatsappReminderUrl(text: string, number: string | null): string {
  return `https://wa.me/${number ?? ""}?text=${encodeURIComponent(text)}`;
}
