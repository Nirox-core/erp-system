import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

function otpSecret(): string {
  const secret = process.env.EMAIL_OTP_SECRET?.trim();
  if (process.env.NODE_ENV === "production") {
    if (!secret || secret.length < 32) {
      throw new Error("EMAIL_OTP_SECRET must be set to at least 32 characters in production");
    }
    return secret;
  }
  return secret && secret.length >= 32 ? secret : "local-dev-email-otp-secret-not-for-production-use!!";
}

export function generateEmailOtpCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function hashEmailOtpCode(userId: string, sessionId: string, code: string): string {
  return createHmac("sha256", otpSecret()).update(`${userId}:${sessionId}:${code}`).digest("hex");
}

export function verifyEmailOtpHash(userId: string, sessionId: string, code: string, expectedHex: string): boolean {
  const got = hashEmailOtpCode(userId, sessionId, code);
  if (got.length !== expectedHex.length) return false;
  return timingSafeEqual(Buffer.from(got, "hex"), Buffer.from(expectedHex, "hex"));
}

/** `n***@domain.com` for challenge UI. */
export function maskEmailAddress(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return "•••";
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const shown = local.length <= 1 ? local : `${local[0]}***`;
  return `${shown}@${domain}`;
}