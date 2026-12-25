import "server-only";

import { randomUUID } from "node:crypto";

import messages from "@/messages/en.json";

import { sendEmail } from "./resend";

export type SecurityEmailKind = "passwordChanged" | "passwordUnconfirmed" | "mfaEnabled" | "mfaDisabled" | "recoveryCodesRegenerated" | "recoveryCodeUsed";

/** Tells the account owner about a change to how they sign in. Never contains a code, a password or a sign-in link. */
export async function sendSecurityEmail(kind: SecurityEmailKind, to: string | null): Promise<void> {
  if (!to) {
    console.error(`[email] security notice ${kind} has no recipient`);
    return;
  }
  const copy = messages.securityEmail;
  const when = `${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`;
  await sendEmail({
    kind: `security.${kind}`,
    to,
    subject: copy[kind].subject,
    text: [copy.greeting, copy[kind].body, copy.when.replace("{when}", when), copy[kind].notYou, copy.signature].join("\n\n"),
    idempotencyKey: `security-${kind}-${randomUUID()}`,
  });
}
