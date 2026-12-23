"use client";

import { useLayoutEffect } from "react";

import { EXPECTED_TENANT_HEADER } from "@/lib/auth/expected-tenant";

let expectedTenantId: string | null = null;
let installed = false;

/** Adds the header to this app's own writes (Server Actions are POSTs to the current page) and nothing else. */
function install(): void {
  if (installed) return;
  installed = true;
  const original = window.fetch;
  window.fetch = function fetchWithExpectedTenant(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? input : null;
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    if (!expectedTenantId || method === "GET" || method === "HEAD") return original.call(window, input, init);
    const url = new URL(request?.url ?? String(input), window.location.href);
    if (url.origin !== window.location.origin) return original.call(window, input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set(EXPECTED_TENANT_HEADER, expectedTenantId);
    return original.call(window, input, { ...init, headers });
  };
}

/**
 * Names the workspace on screen in every write from this tab. When the active workspace changed elsewhere
 * (switched, suspended with a fallback membership, support session), the server refuses instead of saving
 * a stale form into another company's books.
 */
export function WorkspaceRequestGuard({ tenantId }: { tenantId: string }) {
  useLayoutEffect(() => {
    install();
    expectedTenantId = tenantId;
    return () => {
      if (expectedTenantId === tenantId) expectedTenantId = null;
    };
  }, [tenantId]);
  return null;
}
