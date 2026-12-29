import "server-only";

import { randomUUID } from "node:crypto";

import messages from "@/messages/en.json";

import { sendEmail } from "./resend";

/** Login verification code email — not subject to security-alert caps or shared rate limits beyond Postgres send limits. */
export async function sendLoginOtpEmail(to: string, code: string, expiresMinutes: number): Promise<Awaited<ReturnType<typeof sendEmail>>> {
  const copy = messages.loginOtpEmail;
  const subject = copy.subject;
  const text = [copy.greeting, copy.body.replace("{code}", code).replace("{minutes}", String(expiresMinutes)), copy.notYou, copy.signature].join("\n\n");
  const html = [
    `<p>${copy.greeting}</p>`,
    `<p>${copy.bodyHtml.replace("{code}", `<strong class="tabular-nums">${code}</strong>`).replace("{minutes}", String(expiresMinutes))}</p>`,
    `<p>${copy.notYou}</p>`,
    `<p>${copy.signature}</p>`,
  ].join("");
  return sendEmail({
    kind: "auth.login_otp",
    to,
    subject,
    text,
    html,
    idempotencyKey: `login-otp-${randomUUID()}`,
  });
}