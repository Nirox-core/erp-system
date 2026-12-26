/**
 * UPI payment QR for unpaid INR invoices. Pure: the same invoice always gives the same link and code, nothing is fetched.
 * A code is printed only when money is really due, so a paid, void or foreign-currency invoice can never ask for a payment.
 */
import { formatUnits, parseUnits } from "../money/decimal.ts";

import { encodeQr, type QrMatrix } from "./qr-code.ts";

/** Same rule as the tenants_upi_id_format constraint. */
export const UPI_ID_PATTERN = /^[a-zA-Z0-9._-]{2,255}@[a-zA-Z]{2,64}$/;

export type UpiPayee = { upiId: string | null; payeeName: string | null };
export type UpiInvoice = {
  source: string;
  invoiceType: string;
  status: string;
  currency: string;
  balanceDue: string;
  invoiceNumber: string;
};
export type UpiQr = { matrix: QrMatrix; uri: string; caption: string[] };

/** upi://pay link for exactly the balance due; null when this invoice must not carry one. */
export function upiPaymentUri(inv: UpiInvoice, payee: UpiPayee): string | null {
  if (!payee.upiId || !UPI_ID_PATTERN.test(payee.upiId)) return null;
  if (inv.source !== "erp" || inv.invoiceType !== "tax_invoice" || inv.currency !== "INR") return null;
  if (inv.status !== "issued" && inv.status !== "partially_paid") return null;
  const amount = formatUnits(parseUnits(inv.balanceDue), 2);
  if (parseUnits(amount) <= BigInt(0)) return null;
  const name = Array.from(payee.payeeName?.trim() || payee.upiId).slice(0, 99).join("");
  // The UPI ID holds only characters that are safe in a query; payment apps expect its "@" as it is.
  return `upi://pay?pa=${payee.upiId}&pn=${encodeURIComponent(name)}&am=${amount}&cu=INR&tn=${encodeURIComponent(inv.invoiceNumber)}`;
}

/** For the screen: whether this invoice's PDF carries the code, or would once a UPI ID is set. null = it never does. */
export function upiQrState(inv: UpiInvoice, payee: UpiPayee): "active" | "missing" | null {
  if (upiPaymentUri(inv, payee)) return "active";
  return !payee.upiId && upiPaymentUri(inv, { upiId: "any@upi", payeeName: null }) ? "missing" : null;
}

export function upiQrForInvoice(inv: UpiInvoice, payee: UpiPayee): UpiQr | null {
  const uri = upiPaymentUri(inv, payee);
  const matrix = uri ? encodeQr(uri) : null;
  if (!uri || !matrix) return null;
  return { matrix, uri, caption: ["Scan to pay by UPI", `UPI ID: ${payee.upiId}`, `INR ${formatUnits(parseUnits(inv.balanceDue), 2)}`] };
}
