/** Small JSON-over-HTTPS client for vendors called without an SDK. Fixed origins; response bodies are never logged. */
import { AiProviderFailure, type AiFailureReason } from "./types.ts";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function reasonFor(status: number): AiFailureReason {
  if (status === 401 || status === 403) return "auth_failed";
  if (status === 429) return "rate_limited";
  if (status === 408) return "timeout";
  return status >= 500 ? "unavailable" : "bad_request";
}

export async function postJson(fetchImpl: FetchLike, url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<unknown> {
  for (let attempt = 0; ; attempt += 1) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "error", cache: "no-store", signal,
      });
    } catch {
      // Network failure or our own timeout; the cause can hold the request, so only the reason travels on.
      throw new AiProviderFailure(signal?.aborted ? "timeout" : "unavailable");
    }
    if (res.ok) {
      try {
        return (await res.json()) as unknown;
      } catch {
        throw new AiProviderFailure(signal?.aborted ? "timeout" : "unavailable");
      }
    }
    const reason = reasonFor(res.status);
    if (attempt === 0 && (reason === "rate_limited" || reason === "unavailable")) {
      const wait = Math.min(Math.max(Number(res.headers.get("retry-after")) || 1, 1), 5);
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      if (!signal?.aborted) continue;
    }
    throw new AiProviderFailure(reason);
  }
}
