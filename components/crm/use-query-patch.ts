"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";

export function useQueryPatch(pathname: string) {
  const router = useRouter();
  const searchParams = useSearchParams();
  /** The URL asked for last: a second change before the server answers must not undo the first. */
  const asked = useRef(searchParams.toString());
  useEffect(() => {
    asked.current = searchParams.toString();
  }, [searchParams]);
  return useCallback(
    (patch: Record<string, string | undefined>, options: { replace?: boolean } = {}) => {
      const next = new URLSearchParams(asked.current);
      for (const [key, value] of Object.entries(patch)) {
        if (!value) next.delete(key);
        else next.set(key, value);
      }
      const qs = next.toString();
      asked.current = qs;
      router[options.replace ? "replace" : "push"](qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router]
  );
}
