import "server-only";

import { sql } from "drizzle-orm";
import { after } from "next/server";
import { z } from "zod";

import { withLoginTransaction } from "@/lib/db/pool";
import { sendEmail } from "@/lib/email/resend";
import { configuredAppOrigin } from "@/lib/logistics/routing";
import messages from "@/messages/en.json";

import { SECURITY_ALERT_LINKS } from "./event-types";

/**
 * Email half of the workspace security alerts. The in-app half is written by a trigger on audit_logs together with the
 * row (migration 033). Here only the id of the row is passed on: after the response, app.security_alert_claim() reads
 * the committed row and decides whether it is an alert, who gets it, and whether one went out already.
 */
const ALERT_ACTIONS: ReadonlySet<string> = new Set([
  "auth.sign_in_rate_limited",
  "member.role_changed",
  "member.removed",
  "marketplace.credential_updated",
  "marketplace.webhook_secret_rotated",
  "courier.credential_updated",
  "alert.channel_saved",
  "alert.channel_credential_updated",
  "alert.channel_removed",
]);

const claimSchema = z.object({
  kind: z.enum(["sign_in", "access_change", "key_change"]),
  action: z.string(),
  at: z.string(),
  recipients: z.array(z.string().email()).min(1).max(10),
  workspace: z.string().nullable(),
});

/** Called by the audit writers for every row. Does nothing for rows that are no alert. */
export function scheduleSecurityAlert(action: string, auditId: string): void {
  if (!ALERT_ACTIONS.has(action)) return;
  try {
    after(() => sendSecurityAlert(auditId));
  } catch (err) {
    // Scripts have no response to wait for. The in-app alert is stored in any case.
    console.warn("[security-alert] no email: not inside a request", err instanceof Error ? err.name : typeof err);
  }
}

/** Never throws: the change it reports is done. */
export async function sendSecurityAlert(auditId: string): Promise<void> {
  try {
    const rows = await withLoginTransaction((tx) => tx.execute<{ alert: unknown }>(sql`select app.security_alert_claim(${auditId}::uuid) as alert`));
    if (!rows[0]?.alert) return;
    const alert = claimSchema.parse(rows[0].alert);
    const copy = messages.securityAlert;
    const origin = configuredAppOrigin(process.env.NEXT_PUBLIC_APP_URL, process.env.APP_PUBLIC_URL);
    const when = `${new Date(alert.at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    // One line, so a workspace name cannot add lines of its own to the email.
    const workspace = alert.workspace?.replace(/\s+/g, " ").trim();
    const text = [
      messages.securityEmail.greeting,
      copy[alert.kind].body,
      [workspace ? copy.workspace.replace("{name}", () => workspace) : null, messages.securityEmail.when.replace("{when}", when)].filter(Boolean).join("\n"),
      copy[alert.kind].next,
      origin && workspace ? copy.link.replace("{url}", () => `${origin}${SECURITY_ALERT_LINKS[alert.kind]}`) : null,
      messages.securityEmail.signature,
    ];
    for (const [i, to] of alert.recipients.entries()) {
      await sendEmail({
        kind: `security.alert.${alert.kind}`,
        to,
        subject: copy[alert.kind].subject,
        text: text.filter(Boolean).join("\n\n"),
        idempotencyKey: `security-alert-${auditId}-${i}`,
      });
    }
  } catch (err) {
    console.error("[security-alert] email could not be sent", err instanceof Error ? err.message : typeof err);
  }
}
