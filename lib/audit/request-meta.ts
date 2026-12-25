import "server-only";

import { headers } from "next/headers";

export type RequestMeta = {
  requestId: string | null;
  ip: string | null;
  userAgent: string | null;
};

function outsideRequest(err: unknown): boolean {
  return (
    err instanceof Error &&
    /headers|requestAsyncStorage|called outside a request/i.test(err.message)
  );
}

/** Request details stored with an audit row; all null outside a request. */
export async function requestMeta(): Promise<RequestMeta> {
  try {
    const h = await headers();
    const forwarded = h.get("x-forwarded-for");
    return {
      requestId: h.get("x-request-id"),
      ip: forwarded ? forwarded.split(",")[0]?.trim() ?? null : null,
      userAgent: h.get("user-agent"),
    };
  } catch (err) {
    if (outsideRequest(err)) {
      return { requestId: null, ip: null, userAgent: null };
    }
    throw err;
  }
}
