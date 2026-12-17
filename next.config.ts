import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* Server-only DATABASE_URL; no Supabase browser client for operational CRUD (Phase 1). */
  poweredByHeader: false,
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

export default nextConfig;
