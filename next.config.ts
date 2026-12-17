import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const nextConfig: NextConfig = {
  /* Server-only DATABASE_URL; no Supabase browser client for operational CRUD. */
  poweredByHeader: false,
  experimental: {
    // forbidden() → real HTTP 403 for RBAC-denied pages (app/forbidden.tsx).
    authInterrupts: true,
    // Product images are capped at 5 MB and branding logos at 512 KB inside their actions (magic-byte
    // checked); the framework limit only needs headroom for the largest of them plus form fields.
    serverActions: { bodySizeLimit: "6mb" },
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
