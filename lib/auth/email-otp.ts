import "server-only";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export {
  generateEmailOtpCode,
  hashEmailOtpCode,
  maskEmailAddress,
  verifyEmailOtpHash,
} from "./email-otp-core.ts";

const DEV_CAPTURE = path.join(process.cwd(), "tmp", "email-otp-dev.json");

type DevCapture = { at: string; userId: string; sessionId: string; code: string };

export function isDevEmailOtpCaptureAllowed(host: string | null | undefined): boolean {
  if (process.env.NODE_ENV === "production" || process.env.EMAIL_LIVE_ENABLED === "true") return false;
  if (!host) return false;
  const h = host.split(":")[0]?.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/** Loopback-only stub transport: never returned to clients or logs. */
export async function captureDevEmailOtp(userId: string, sessionId: string, code: string): Promise<void> {
  if (process.env.NODE_ENV === "production" || process.env.EMAIL_LIVE_ENABLED === "true") return;
  await mkdir(path.dirname(DEV_CAPTURE), { recursive: true });
  const payload: DevCapture = { at: new Date().toISOString(), userId, sessionId, code };
  await writeFile(DEV_CAPTURE, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
}

export async function readDevEmailOtpCapture(): Promise<DevCapture | null> {
  try {
    const raw = await readFile(DEV_CAPTURE, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const o = parsed as DevCapture;
    if (typeof o.code !== "string" || typeof o.userId !== "string" || typeof o.sessionId !== "string") return null;
    return o;
  } catch {
    return null;
  }
}

export const EMAIL_OTP_DEV_CAPTURE_PATH = DEV_CAPTURE;