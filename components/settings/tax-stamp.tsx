"use client";

import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";

type Stamp = {
  /** The version to send for a form that was loaded with `loaded`. */
  current: (loaded: string) => string;
  /** One of these forms saved: the version went from `sent` to `next`. */
  saved: (sent: string, next: string) => void;
};

const TaxStampContext = createContext<Stamp | null>(null);

/**
 * Tax rates and Transport charge save to the same tax profile, so each save changes the version the other one was loaded
 * with. This follows only the saves made on this page: a colleague's change in between still makes the next save `stale`.
 */
export function TaxStampProvider({ children }: { children: ReactNode }) {
  const own = useRef(new Map<string, string>());
  const stamp = useMemo<Stamp>(
    () => ({
      current: (loaded) => {
        let version = loaded;
        for (let next = own.current.get(version); next !== undefined && next !== version; next = own.current.get(version)) version = next;
        return version;
      },
      saved: (sent, next) => void own.current.set(sent, next),
    }),
    []
  );
  return <TaxStampContext.Provider value={stamp}>{children}</TaxStampContext.Provider>;
}

export function useTaxStamp(): Stamp {
  const stamp = useContext(TaxStampContext);
  if (!stamp) throw new Error("useTaxStamp needs a TaxStampProvider");
  return stamp;
}
