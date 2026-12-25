/** Pure half of GET /api/health. */
export const HEALTH_TIMEOUT_MS = 3_000;

/** True when `probe` answers in time. A late failure of the probe is already handled here. */
export async function answersInTime(probe: Promise<unknown>, timeoutMs = HEALTH_TIMEOUT_MS): Promise<{ ok: true } | { ok: false; reason: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ ok: false; reason: string }>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), timeoutMs);
  });
  const answer = probe.then(
    () => ({ ok: true }) as const,
    // Only the code or name: a connection error message holds host and user.
    (err: unknown) => {
      const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : null;
      return { ok: false as const, reason: code ?? (err instanceof Error ? err.name : "unknown") };
    }
  );
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

export function healthResponse(dbOk: boolean, now = new Date()): Response {
  return Response.json(
    { status: dbOk ? "ok" : "degraded", db: dbOk ? "ok" : "error", timestamp: now.toISOString() },
    { status: dbOk ? 200 : 503, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } }
  );
}
