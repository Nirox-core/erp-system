import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const nextConfig: NextConfig = {
  /* Server-only DATABASE_URL; no Supabase browser client for operational CRUD. */
  poweredByHeader: false,
  experimental: {
    // forbidden() → real HTTP 403 for RBAC-denied pages (app/forbidden.tsx).
    authInterrupts: true,
    // Branding logo uploads are capped at 512 KB in the action; leave headroom for the form.
    serverActions: { bodySizeLimit: "1mb" },
  },
  async headers() {
    const base = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    ];
    // Public token links: never leak the token via Referer, never index.
    const publicTokenRoute = [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
      { key: "Cache-Control", value: "private, no-store" },
    ];
    return [
      { source: "/:path*", headers: base },
      { source: "/quote/:path*", headers: publicTokenRoute },
      { source: "/track/:path*", headers: publicTokenRoute },
    ];
  },
};

export default withNextIntl(nextConfig);
