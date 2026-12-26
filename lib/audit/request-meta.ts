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

/** The client chooses these headers, and an audit row stays forever. */
const cut = (value: string | null | undefined, max: number): string | null => value?.trim().slice(0, max) || null;

/** Request details stored with an audit row; all null outside a request. */
export async function requestMeta(): Promise<RequestMeta> {
  try {
    const h = await headers();
    const forwarded = h.get("x-forwarded-for");
    return {
      requestId: cut(h.get("x-request-id"), 100),
      ip: cut(forwarded?.split(",")[0], 64),
      userAgent: cut(h.get("user-agent"), 500),
    };
  } catch (err) {
    if (outsideRequest(err)) {
      return { requestId: null, ip: null, userAgent: null };
    }
    throw err;
  }
}
