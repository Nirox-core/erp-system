/**
 * Resend HTTP transport. Pure (fetch and configuration are passed in), so it can be tested without a network.
 * Fails closed: without EMAIL_LIVE_ENABLED=true, a key and a sender it never calls out, and records a sanitized entry instead.
 */
import { createHash } from "node:crypto";

export const RESEND_ENDPOINT = "https://api.resend.com/emails";
const TIMEOUT_MS = 5_000;
const MAX_RESPONSE_CHARS = 10_000;

export type EmailMessage = {
  /** Stable name of the message, safe to log. */
  kind: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Same key = same email: Resend drops repeats. */
  idempotencyKey: string;
};

export type EmailConfig = { liveEnabled: boolean; apiKey: string | undefined; from: string | undefined };

export type EmailResult =
  | { status: "sent"; id: string }
  | { status: "skipped"; reason: "live_disabled" | "not_configured" }
  | { status: "failed"; reason: "timeout" | "network" | "rejected" | "bad_response" | "invalid_message"; httpStatus?: number };

/** What may be logged or kept: never the body, the subject, the address or the key. */
export type EmailDelivery = { at: string; kind: string; toRef: string; status: EmailResult["status"]; reason: string | null; httpStatus: number | null };

const DELIVERY_KEEP = 50;
const deliveryLog: EmailDelivery[] = [];

/** The last attempts of this process, without addresses or content. For local work and tests. */
export function recentEmailDeliveries(): readonly EmailDelivery[] {
  return deliveryLog;
}

export function appendEmailDelivery(message: EmailMessage, result: EmailResult, now = new Date()): EmailDelivery {
  const record = deliveryRecord(message, result, now);
  deliveryLog.push(record);
  if (deliveryLog.length > DELIVERY_KEEP) deliveryLog.shift();
  return record;
}

export function emailConfig(env: Record<string, string | undefined>): EmailConfig {
  return {
    liveEnabled: env.EMAIL_LIVE_ENABLED === "true",
    apiKey: env.RESEND_API_KEY?.trim() || undefined,
    from: env.EMAIL_FROM?.trim() || undefined,
  };
}

export function recipientRef(address: string): string {
  return createHash("sha256").update(address.trim().toLowerCase()).digest("hex").slice(0, 16);
}

export function deliveryRecord(message: EmailMessage, result: EmailResult, now = new Date()): EmailDelivery {
  return {
    at: now.toISOString(),
    kind: message.kind,
    toRef: recipientRef(message.to),
    status: result.status,
    reason: result.status === "sent" ? null : result.reason,
    httpStatus: result.status === "failed" ? result.httpStatus ?? null : null,
  };
}

/** Never throws: an email that cannot be sent must not undo the change it reports. */
export async function sendViaResend(message: EmailMessage, config: EmailConfig, fetchImpl: typeof fetch, timeoutMs = TIMEOUT_MS): Promise<EmailResult> {
  if (!config.liveEnabled) return { status: "skipped", reason: "live_disabled" };
  if (!config.apiKey || !config.from) return { status: "skipped", reason: "not_configured" };
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(message.to)) return { status: "failed", reason: "invalid_message" };

  let response: Response;
  let body: string;
  try {
    response = await fetchImpl(RESEND_ENDPOINT, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
        "idempotency-key": message.idempotencyKey,
      },
      body: JSON.stringify({
        from: config.from,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      }),
    });
    body = await response.text();
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return { status: "failed", reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network" };
  }
  // The error body can quote the message, so only the status leaves this function.
  if (!response.ok) return { status: "failed", reason: "rejected", httpStatus: response.status };
  try {
    const parsed: unknown = body.length <= MAX_RESPONSE_CHARS ? JSON.parse(body) : null;
    const id = parsed && typeof parsed === "object" && "id" in parsed ? parsed.id : null;
    if (typeof id === "string" && /^[\w-]{1,100}$/.test(id)) return { status: "sent", id };
  } catch {
    // Not JSON: reported as bad_response below.
  }
  return { status: "failed", reason: "bad_response", httpStatus: response.status };
}
