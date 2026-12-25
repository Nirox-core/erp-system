import "server-only";

import { deliveryRecord, emailConfig, sendViaResend, type EmailDelivery, type EmailMessage, type EmailResult } from "./resend-core";

const KEEP = 50;
const deliveries: EmailDelivery[] = [];

/** The last attempts of this process, without addresses or content. For local work and tests. */
export function recentEmailDeliveries(): readonly EmailDelivery[] {
  return deliveries;
}

/** Sends through Resend, or records the attempt when live email is off. Never throws. */
export async function sendEmail(message: EmailMessage): Promise<EmailResult> {
  const result = await sendViaResend(message, emailConfig(process.env), fetch);
  const record = deliveryRecord(message, result);
  deliveries.push(record);
  if (deliveries.length > KEEP) deliveries.shift();
  const line = `[email] ${JSON.stringify(record)}`;
  if (result.status === "failed") console.error(line);
  // In production a skipped security email is a missing setting, not normal operation.
  else if (result.status === "skipped" && process.env.NODE_ENV === "production") console.warn(line);
  else console.info(line);
  return result;
}
