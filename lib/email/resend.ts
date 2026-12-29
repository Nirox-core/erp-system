import "server-only";

import { appendEmailDelivery, emailConfig, recentEmailDeliveries, sendViaResend, type EmailMessage, type EmailResult } from "./resend-core.ts";

export { recentEmailDeliveries };

/** Sends through Resend, or records the attempt when live email is off. Never throws (except login OTP fail-closed in production). */
export async function sendEmail(message: EmailMessage): Promise<EmailResult> {
  const config = emailConfig(process.env);
  const isLoginOtp = message.kind === "auth.login_otp";
  if (isLoginOtp && process.env.NODE_ENV === "production" && (!config.liveEnabled || !config.apiKey || !config.from)) {
    console.error("[email-otp] live email is not configured; refusing to send login verification code");
    return { status: "skipped", reason: "not_configured" };
  }
  const result = await sendViaResend(message, config, fetch);
  const record = appendEmailDelivery(message, result);
  const line = `[email] ${JSON.stringify(record)}`;
  if (result.status === "failed") console.error(line);
  // In production a skipped security email is a missing setting, not normal operation.
  else if (result.status === "skipped" && process.env.NODE_ENV === "production" && !isLoginOtp) console.warn(line);
  else if (result.status === "skipped" && process.env.NODE_ENV === "production" && isLoginOtp) console.error(`[email-otp] ${JSON.stringify(record)}`);
  else console.info(line);
  return result;
}
