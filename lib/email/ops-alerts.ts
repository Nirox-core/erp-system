import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { after } from "next/server";
import { z } from "zod";

import { withLoginTransaction } from "@/lib/db/pool";

import { alertFingerprint, createMemoryDedupe, errorAlert, jobFailureAlerts, type OpsAlert, type TerminalJobFailure } from "./ops-alerts-core";
import { sendEmail } from "./resend";

export type { TerminalJobFailure } from "./ops-alerts-core";

/** Only while Postgres does not answer. Few keys: these emails are not in the daily limit Postgres keeps. */
const memoryDedupe = createMemoryDedupe(30 * 60_000, 5);

async function admit(alert: OpsAlert): Promise<{ send: boolean; suppressed: number }> {
  const fingerprint = alertFingerprint(alert);
  try {
    return await withLoginTransaction(async (tx) => {
      const rows = await tx.execute<{ send: boolean; suppressed_before: number }>(sql`select * from app.ops_alert_admit(${alert.kind}, ${fingerprint})`);
      return { send: rows[0]?.send === true, suppressed: rows[0]?.suppressed_before ?? 0 };
    });
  } catch (err) {
    console.error("[ops-alert] Postgres could not be asked about repeats", err instanceof Error ? err.name : typeof err);
    return { send: memoryDedupe(fingerprint), suppressed: 0 };
  }
}

/** To ALERT_OPS_EMAIL, at most one email per problem in 30 minutes. Never throws: the request or job it reports goes on. */
async function sendOpsAlert(alert: OpsAlert): Promise<void> {
  try {
    const to = z.string().trim().email().safeParse(process.env.ALERT_OPS_EMAIL);
    if (!to.success) {
      if (process.env.NODE_ENV === "production") console.warn("[ops-alert] not sent: ALERT_OPS_EMAIL is not set to an email address");
      return;
    }
    const { send, suppressed } = await admit(alert);
    if (!send) return;
    await sendEmail({
      kind: `ops.${alert.kind}`,
      to: to.data,
      subject: `[ERP] ${alert.subject}`.slice(0, 200),
      text: [
        ...alert.lines,
        "",
        `Time: ${new Date().toISOString()}`,
        ...(suppressed > 0 ? [`Repeats since the last email: ${suppressed}`] : []),
        "The same problem is not reported again for 30 minutes. Details are in the server log.",
      ].join("\n"),
      idempotencyKey: `ops-${randomUUID()}`,
    });
  } catch (err) {
    console.error("[ops-alert] failed", err instanceof Error ? err.name : typeof err);
  }
}

/** An error nobody handled. `where` is a route pattern or a job name, never a real URL. */
export async function reportServerError(err: unknown, where: string): Promise<void> {
  await sendOpsAlert(errorAlert(err, where));
}

/** The same for a handler that answers the error itself: the answer does not wait for the email. */
export function reportServerErrorLater(err: unknown, where: string): void {
  const report = () => reportServerError(err, where);
  try {
    after(report);
  } catch {
    // Not inside a request (script or test): nothing to wait for. reportServerError() never rejects.
    void report();
  }
}

/** Jobs that will not be tried again. */
export async function reportJobFailures(failures: readonly TerminalJobFailure[]): Promise<void> {
  await Promise.all(jobFailureAlerts(failures).map(sendOpsAlert));
}
