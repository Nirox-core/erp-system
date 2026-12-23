import { useEffect, useState } from "react";

/** Starts at the server's render time (no hydration mismatch), then ticks on the client. */
export function useNow(serverNowMs: number, everyMs = 30_000): number {
  const [now, setNow] = useState(serverNowMs);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
