import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

import { securityHeaders } from "./lib/security/headers";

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
    const base = securityHeaders({ nodeEnv: process.env.NODE_ENV, supabaseUrl: process.env.SUPABASE_URL });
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
