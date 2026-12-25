/** Browser protection headers. Pure: read by next.config.ts and by unit tests. */
export type HeaderEnv = { nodeEnv: string | undefined; supabaseUrl: string | undefined };

export const CSP_REPORT_PATH = "/api/csp-report";

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const { origin, protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? origin : null;
  } catch {
    // Not a URL: the policy then allows this site only.
    return null;
  }
}

/**
 * 'unsafe-inline' stays for scripts and styles: Next.js writes inline scripts, and a nonce would force every page to be
 * rendered per request. The policy still stops foreign scripts, framing, plugins and forms that post elsewhere.
 */
export function contentSecurityPolicy({ nodeEnv, supabaseUrl }: HeaderEnv): string {
  const dev = nodeEnv !== "production";
  const storage = originOf(supabaseUrl);
  const list = (...sources: (string | null | false)[]) => sources.filter(Boolean).join(" ");
  return [
    "default-src 'self'",
    `script-src ${list("'self'", "'unsafe-inline'", dev && "'unsafe-eval'")}`,
    "style-src 'self' 'unsafe-inline'",
    // data: = the QR code of the two-step setup; blob: = previews of chosen images; storage = signed product image URLs.
    `img-src ${list("'self'", "data:", "blob:", storage)}`,
    "font-src 'self' data:",
    `connect-src ${list("'self'", storage, dev && "ws:")}`,
    "worker-src 'self' blob:",
    `frame-src ${list("'self'", "blob:", storage)}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join("; ");
}

export function securityHeaders(env: HeaderEnv): { key: string; value: string }[] {
  return [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
    // Report-only first: it blocks nothing until the reports are quiet.
    { key: "Content-Security-Policy-Report-Only", value: contentSecurityPolicy(env) },
    ...(env.nodeEnv === "production" ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }] : []),
  ];
}
