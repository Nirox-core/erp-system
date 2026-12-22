/**
 * Live notification channels. Every request:
 *   - targets a fixed provider origin (or an SSRF-checked Slack webhook URL, re-validated here
 *     right before the call even though it was validated on save),
 *   - uses `redirect: "error"` so a 3xx can never bounce the server elsewhere,
 *   - is bounded by the caller's AbortSignal (worker timeout),
 *   - returns only status codes / provider message ids, never echoes secrets.
 *
 * KNOWN BOUNDARY (Part 1): email (SMTP) and web_push (VAPID + aes128gcm payload encryption) need
 * a transport we have not added yet; they return `not_supported` (non-retryable) in live mode.
 * Sandbox mode exercises them end to end.
 */
import { METERED_CHANNELS, type NotificationChannel } from "../../lib/notifications/events.ts";
import { TELEGRAM_API_ORIGIN, checkSlackWebhookUrl } from "../../lib/notifications/ssrf.ts";
import { renderText, slackPayload } from "./format.ts";
import type { DispatchErrorCode, DispatchInput, DispatchOutcome, NotificationAdapter } from "./types.ts";

type Fetch = typeof fetch;

function str(target: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = target[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** HTTP status -> outcome. 401/403 disable the channel (credentials_rejected) via notify_job_finish. */
export function classifyHttpStatus(status: number, goneCode: DispatchErrorCode = "provider_rejected"): DispatchOutcome {
  if (status >= 200 && status < 300) return { ok: true, sandbox: false, response: { status } };
  if (status === 401 || status === 403) return { ok: false, retryable: false, errorCode: "credentials_rejected", response: { status } };
  if (status === 404 || status === 410) return { ok: false, retryable: false, errorCode: goneCode, response: { status } };
  if (status === 408) return { ok: false, retryable: true, errorCode: "timeout", response: { status } };
  if (status === 429) return { ok: false, retryable: true, errorCode: "rate_limited", response: { status } };
  if (status >= 500) return { ok: false, retryable: true, errorCode: "provider_unavailable", response: { status } };
  return { ok: false, retryable: false, errorCode: "provider_rejected", response: { status } };
}

async function post(fetchImpl: Fetch, url: string, init: { headers: Record<string, string>; body: string; signal: AbortSignal },
                    goneCode?: DispatchErrorCode): Promise<DispatchOutcome> {
  const started = Date.now();
  try {
    const res = await fetchImpl(url, { method: "POST", redirect: "error", cache: "no-store", ...init });
    // Drain (bounded) so the socket is released; the body is never logged or stored.
    await res.arrayBuffer().catch(() => undefined);
    const outcome = classifyHttpStatus(res.status, goneCode);
    return outcome.ok ? { ...outcome, response: { ...outcome.response, ms: Date.now() - started } } : outcome;
  } catch (err) {
    if (init.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return { ok: false, retryable: true, errorCode: "timeout" };
    }
    return { ok: false, retryable: true, errorCode: "network_error" };
  }
}

function missing(): DispatchOutcome {
  return { ok: false, retryable: false, errorCode: "credentials_missing" };
}

async function sendSlack(fetchImpl: Fetch, input: DispatchInput): Promise<DispatchOutcome> {
  const raw = input.secrets?.webhook_url;
  if (!raw) return missing();
  const check = checkSlackWebhookUrl(raw);
  if (!check.ok) return { ok: false, retryable: false, errorCode: "url_rejected" };
  return post(fetchImpl, check.url.toString(), {
    headers: { "content-type": "application/json" },
    body: JSON.stringify(slackPayload(input.message)),
    signal: input.signal,
  }, "webhook_gone");
}

async function sendTelegram(fetchImpl: Fetch, input: DispatchInput): Promise<DispatchOutcome> {
  const token = input.secrets?.bot_token;
  const chatId = str(input.target, "chat_id");
  if (!token || !/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/.test(token)) return missing();
  if (!chatId) return { ok: false, retryable: false, errorCode: "recipient_unreachable" };
  return post(fetchImpl, `${TELEGRAM_API_ORIGIN}/bot${token}/sendMessage`, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: renderText(input.message, 4000), disable_web_page_preview: true }),
    signal: input.signal,
  });
}

async function sendWhatsApp(fetchImpl: Fetch, input: DispatchInput): Promise<DispatchOutcome> {
  const token = input.secrets?.access_token;
  const phoneNumberId = str(input.target, "phone_number_id");
  const template = str(input.target, "template_name");
  if (!token || !phoneNumberId || !/^\d{6,20}$/.test(phoneNumberId) || !template) return missing();
  const to = input.recipient.phone?.replace(/^\+/, "");
  if (!to) return { ok: false, retryable: false, errorCode: "recipient_unreachable" };
  // Business-initiated messages must use an approved template; the alert text is its one body param.
  return post(fetchImpl, `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: template,
        language: { code: str(input.target, "language") ?? "en" },
        components: [{ type: "body", parameters: [{ type: "text", text: renderText(input.message, 900) }] }],
      },
    }),
    signal: input.signal,
  });
}

async function sendSms(fetchImpl: Fetch, input: DispatchInput): Promise<DispatchOutcome> {
  const to = input.recipient.phone;
  if (!to) return { ok: false, retryable: false, errorCode: "recipient_unreachable" };
  if (input.provider === "twilio") {
    const sid = str(input.target, "account_sid");
    const from = str(input.target, "from");
    const token = input.secrets?.auth_token;
    if (!sid || !/^AC[0-9a-f]{32}$/.test(sid) || !from || !token) return missing();
    const form = new URLSearchParams({ To: to, Body: renderText(input.message, 320) });
    form.set(from.startsWith("MG") ? "MessagingServiceSid" : "From", from);
    return post(fetchImpl, `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
      },
      body: form.toString(),
      signal: input.signal,
    });
  }
  if (input.provider === "msg91") {
    const key = input.secrets?.auth_key;
    const templateId = str(input.target, "template_id");
    if (!key || !templateId) return missing();
    // India DLT: the registered template carries the text; the alert title is its variable.
    return post(fetchImpl, "https://control.msg91.com/api/v5/flow/", {
      headers: { "content-type": "application/json", authkey: key },
      body: JSON.stringify({
        template_id: templateId,
        sender: str(input.target, "sender_id"),
        recipients: [{ mobiles: to.replace(/^\+/, ""), var1: input.message.title.slice(0, 30) }],
      }),
      signal: input.signal,
    });
  }
  return { ok: false, retryable: false, errorCode: "not_supported" };
}

export function createLiveAdapter(channel: NotificationChannel, fetchImpl: Fetch = fetch): NotificationAdapter {
  return {
    channel,
    metered: METERED_CHANNELS.includes(channel),
    async send(input: DispatchInput): Promise<DispatchOutcome> {
      switch (channel) {
        case "slack":
          return sendSlack(fetchImpl, input);
        case "telegram":
          return sendTelegram(fetchImpl, input);
        case "whatsapp":
          return sendWhatsApp(fetchImpl, input);
        case "sms":
          return sendSms(fetchImpl, input);
        case "email":
        case "web_push":
          return { ok: false, retryable: false, errorCode: "not_supported" };
      }
    },
  };
}
