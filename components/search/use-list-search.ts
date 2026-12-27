"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useOptimistic, useRef, useTransition } from "react";

import type { ListPage } from "@/lib/search/page";
import type { ListDef, ListKey } from "@/lib/search/registry";
import type { SearchState } from "@/lib/search/state";
import { definitionOf, listParams } from "@/lib/search/ui";
import type { MembershipRole } from "@/types";

export type ListSearch = {
  listKey: ListKey;
  view: string;
  role: MembershipRole;
  def: ListDef;
  /** What the user has chosen so far: ahead of the list while the server is still answering. */
  state: SearchState;
  pending: boolean;
  /** Puts a search in the URL. `replace` = no new step for the Back button (typing). */
  apply: (next: SearchState, options?: { replace?: boolean }) => void;
  /** Changes other parameters of the page: page number, rows per page, an opened document. */
  patch: (params: Record<string, string | undefined>) => void;
};

const NONE: Readonly<Record<string, string>> = {};

/** The search of the list on screen. The URL is the only place where it is kept. `pinned` = parameters every link of the page needs. */
export function useListSearch(list: Pick<ListPage<unknown>, "listKey" | "view" | "role" | "search">, pinned: Readonly<Record<string, string>> = NONE): ListSearch {
  const { listKey, view, role } = list;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [state, setState] = useOptimistic(list.search);
  /** The URL asked for last. Until the server answers it is ahead of `searchParams`, and the next change must not undo it. */
  const asked = useRef(searchParams.toString());
  useEffect(() => {
    if (!pending) asked.current = searchParams.toString();
  }, [pending, searchParams]);

  const go = useCallback(
    (params: URLSearchParams, replace = false) => {
      for (const [key, value] of Object.entries(pinned)) params.set(key, value);
      const query = params.toString();
      asked.current = query;
      router[replace ? "replace" : "push"](query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [pathname, pinned, router]
  );

  const apply = useCallback(
    (next: SearchState, options: { replace?: boolean } = {}) => {
      startTransition(() => {
        setState(next);
        go(listParams(new URLSearchParams(asked.current), listKey, next), options.replace);
      });
    },
    [go, listKey, setState]
  );

  const patch = useCallback(
    (params: Record<string, string | undefined>) => {
      const next = new URLSearchParams(asked.current);
      for (const [key, value] of Object.entries(params)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      startTransition(() => go(next));
    },
    [go]
  );

  const def = definitionOf(listKey, view);
  return useMemo(() => ({ listKey, view, role, def, state, pending, apply, patch }), [listKey, view, role, def, state, pending, apply, patch]);
}
