/**
 * Outbound URL validation for webhooks and push endpoints (pure). Checked before a URL is saved
 * and again right before every dispatch (with `redirect: "error"` on the request), so a stored
 * value can never point the server at itself, the cloud metadata service or a private network.
 *
 * Rules: absolute https only, port 443, no userinfo, no IP literals, no single-label / local /
 * internal hostnames, and the host must match the channel's allowlist.
 */
export type UrlRejection =
  | "invalid_url"
  | "https_required"
  | "credentials_in_url"
  | "port_not_allowed"
  | "ip_literal"
  | "private_host"
  | "host_not_allowed"
  | "path_not_allowed";

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: UrlRejection };

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".intranet", ".lan", ".home", ".corp", ".localdomain", ".arpa"];

/** True for any IPv4 / IPv6 literal (after WHATWG normalisation of 0x7f.1, 2130706433, [::1] ...). */
export function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith("[") && hostname.endsWith("]")) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/** Private / loopback / link-local / CGNAT / multicast / unspecified IPv4 (RFC 1918, 3927, 6598, 5735). */
export function isPrivateIpv4(hostname: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function checkOutboundUrl(
  raw: unknown,
  opts: { allowHost: (host: string) => boolean; allowPath?: (path: string) => boolean }
): UrlCheck {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048 || /[\s\u0000-\u001f]/.test(raw)) {
    return { ok: false, reason: "invalid_url" };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // Not parseable as an absolute URL.
    return { ok: false, reason: "invalid_url" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "https_required" };
  if (url.username || url.password) return { ok: false, reason: "credentials_in_url" };
  if (url.port !== "" && url.port !== "443") return { ok: false, reason: "port_not_allowed" };
  const host = url.hostname.toLowerCase();
  if (isIpLiteral(host)) return { ok: false, reason: isPrivateIpv4(host) || host.startsWith("[") ? "private_host" : "ip_literal" };
  if (!host.includes(".") || host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s)) || host.endsWith(".")) {
    return { ok: false, reason: "private_host" };
  }
  if (!opts.allowHost(host)) return { ok: false, reason: "host_not_allowed" };
  if (opts.allowPath && !opts.allowPath(url.pathname)) return { ok: false, reason: "path_not_allowed" };
  return { ok: true, url };
}

/** Slack incoming webhooks and workflow triggers. */
export function checkSlackWebhookUrl(raw: unknown): UrlCheck {
  return checkOutboundUrl(raw, {
    allowHost: (h) => h === "hooks.slack.com",
    allowPath: (p) => /^\/(services|workflows|triggers)\/[A-Za-z0-9/_-]{8,200}$/.test(p),
  });
}

/** Browser push services (Chrome/FCM, Firefox, Edge/WNS, Safari). */
export function checkPushEndpoint(raw: unknown): UrlCheck {
  return checkOutboundUrl(raw, {
    allowHost: (h) =>
      h === "fcm.googleapis.com" ||
      h === "android.googleapis.com" ||
      h === "updates.push.services.mozilla.com" ||
      h === "web.push.apple.com" ||
      /^[a-z0-9-]+\.notify\.windows\.com$/.test(h),
  });
}

export const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
