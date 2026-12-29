import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** Loopback dev + scripts/tests only — no `server-only` so CLI helpers can import it. */
export const EMAIL_OTP_DEV_CAPTURE_PATH = path.join(process.cwd(), "tmp", "email-otp-dev.json");

export type DevEmailOtpCapture = { at: string; userId: string; sessionId: string; code: string };

function isLoopbackHost(host: string | null | undefined): boolean {
  if (!host) return false;
  const h = host.split(":")[0]?.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/** Local stub only. Production stays closed unless Playwright sets EMAIL_OTP_DEV_CAPTURE=1. */
export function isDevEmailOtpCaptureAllowed(host: string | null | undefined): boolean {
  if (process.env.EMAIL_LIVE_ENABLED === "true") return false;
  if (!isLoopbackHost(host)) return false;
  if (process.env.NODE_ENV === "production" && process.env.EMAIL_OTP_DEV_CAPTURE !== "1") return false;
  return true;
}

/** Loopback-only stub transport: never returned to clients or logs. */
export async function captureDevEmailOtp(userId: string, sessionId: string, code: string): Promise<void> {
  if (process.env.EMAIL_LIVE_ENABLED === "true") return;
  if (process.env.NODE_ENV === "production" && process.env.EMAIL_OTP_DEV_CAPTURE !== "1") return;
  await mkdir(path.dirname(EMAIL_OTP_DEV_CAPTURE_PATH), { recursive: true });
  const payload: DevEmailOtpCapture = { at: new Date().toISOString(), userId, sessionId, code };
  await writeFile(EMAIL_OTP_DEV_CAPTURE_PATH, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
}

export async function readDevEmailOtpCapture(): Promise<DevEmailOtpCapture | null> {
  try {
    const raw = await readFile(EMAIL_OTP_DEV_CAPTURE_PATH, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const o = parsed as DevEmailOtpCapture;
    if (typeof o.code !== "string" || typeof o.userId !== "string" || typeof o.sessionId !== "string") return null;
    return o;
  } catch {
    return null;
  }
}