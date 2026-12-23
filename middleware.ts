import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

/** Signed-in only. Roles are checked on the server: `/admin` answers 403 to everyone but super_admin. */
const PROTECTED_PREFIXES = ["/dashboard", "/settings", "/onboarding", "/catalog", "/inventory", "/integrations", "/orders", "/pos", "/b2b", "/invoices", "/crm", "/price-lists", "/quotations", "/logistics", "/help", "/procurement", "/reconciliation", "/ai", "/admin"];

function matches(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Refreshes the Supabase session cookie (getClaims verifies + refreshes) and gates
 * protected pages. This is a UX gate only: every page, action, and route handler re-verifies
 * the session on the server and Postgres re-verifies the token in each transaction.
 */
export async function middleware(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  if (!requestHeaders.get("x-request-id")) {
    requestHeaders.set("x-request-id", crypto.randomUUID());
  }

  let response = NextResponse.next({ request: { headers: requestHeaders } });

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY;
  if (!url || !key) {
    console.error("[middleware] SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY not configured");
    return response;
  }

  const supabase = createServerClient(url, key, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        requestHeaders.set("cookie", request.headers.get("cookie") ?? "");
        response = NextResponse.next({ request: { headers: requestHeaders } });
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
        for (const [header, value] of Object.entries(headers ?? {})) {
          response.headers.set(header, value);
        }
      },
    },
  });

  const { data } = await supabase.auth.getClaims();
  const signedIn = Boolean(data?.claims?.sub);
  const { pathname, search } = request.nextUrl;

  if (!signedIn && matches(pathname, PROTECTED_PREFIXES)) {
    const target = request.nextUrl.clone();
    target.pathname = "/sign-in";
    target.search = `?next=${encodeURIComponent(pathname + search)}`;
    return NextResponse.redirect(target);
  }
  // Signed-in users on /sign-in are redirected by the page itself after a DB-verified check
  // (a revoked-but-unexpired JWT would otherwise loop between /sign-in and /dashboard).

  response.headers.set("x-request-id", requestHeaders.get("x-request-id") ?? "");
  return response;
}

export const config = {
  matcher: [
    // Skip static assets and public token routes (quote / tracking pages carry no session).
    "/((?!_next/static|_next/image|favicon.ico|icon.svg|quote/|track/|.*\\.(?:png|jpg|jpeg|svg|webp|ico)$).*)",
  ],
};
