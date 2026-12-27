"use client";

import { useTranslations } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { loadSearchGroupsAction, loadSearchRowsAction } from "@/app/(dashboard)/search/actions";
import { useActionMessage } from "@/components/settings/use-action-message";
import type { ActionResultWith } from "@/lib/db/errors";
import type { SearchGroup, SearchGroups, SearchPage, SearchRequest } from "@/lib/search/engine";
import type { ListPage } from "@/lib/search/page";
import type { ListKey } from "@/lib/search/registry";
import { searchToParams, toSearchInput } from "@/lib/search/state";

import { settle } from "./settle";

/** Rows of an opened group per page. */
export const GROUP_PAGE = 25;
/** The server sends the largest 100 sub-groups with their group; the rest follow in pages of the same size. */
const MORE_GROUPS = 100;

export type GroupPath = (string | null)[];
/** What is under one opened header. `rows` stays on screen while another page loads. */
export type GroupPart<T> = { path: GroupPath; page: number; loading: boolean; error: string | null; rows: T[]; total: number };
type MoreGroups = { loading: boolean; error: string | null; groups: SearchGroup[] };
type Opened<T> = { signature: string; groups: SearchGroups | null; parts: Record<string, GroupPart<T>>; more: Record<string, MoreGroups> };

export const pathKey = (path: GroupPath) => JSON.stringify(path);

/**
 * The opened groups of a list. A group is read when its header is pressed, with the search of the list on screen; another search
 * closes them all, and a refresh of the page after a change reads the open ones again.
 */
export function useGroupParts<T>(list: ListPage<T>) {
  const message = useActionMessage();
  const tErrors = useTranslations("errors");
  const { listKey, view, search, groups } = list;
  const levels = search.groupBy.length;
  const signature = `${listKey}/${view}?${searchToParams(listKey, search)}`;
  const [opened, setOpened] = useState<Opened<T>>({ signature, groups, parts: {}, more: {} });
  if (opened.signature !== signature) setOpened({ signature, groups, parts: {}, more: {} });
  // Read again: the sub-groups fetched on top of the old headers may have moved into the new ones.
  else if (opened.groups !== groups) setOpened({ ...opened, groups, more: {} });
  const tokens = useRef(new Map<string, number>());
  const again = useRef<(path: GroupPath, page: number) => Promise<void>>(async () => {});

  const load = useCallback(
    async (path: GroupPath, page: number) => {
      const key = pathKey(path);
      const token = (tokens.current.get(key) ?? 0) + 1;
      tokens.current.set(key, token);
      // The page got its rows from the same source, so they have the same type.
      const read = loadSearchRowsAction as unknown as (listKey: ListKey, view: string, request: SearchRequest) => Promise<ActionResultWith<SearchPage<T>>>;
      const result = await settle(read(listKey, view, { search: toSearchInput(search), path, page, pageSize: GROUP_PAGE }));
      if (tokens.current.get(key) !== token) return;
      // The last row of this page left the group: show the page before it.
      if (result?.ok && !result.data.rows.length && result.data.total > 0 && page > 1) return again.current(path, Math.ceil(result.data.total / GROUP_PAGE));
      setOpened((now) => {
        const part = now.parts[key];
        // Closed, or another search, while the rows were on their way.
        if (now.signature !== signature || !part) return now;
        const next = !result ? { ...part, loading: false, error: tErrors("noReply") } : result.ok ? { ...part, loading: false, error: null, rows: result.data.rows, total: result.data.total, page: result.data.page } : { ...part, loading: false, error: message(result) };
        return { ...now, parts: { ...now.parts, [key]: next } };
      });
    },
    [listKey, message, search, signature, tErrors, view]
  );
  useEffect(() => {
    again.current = load;
  }, [load]);

  const open = useCallback(
    (path: GroupPath, page = 1) => {
      const key = pathKey(path);
      setOpened((now) => ({ ...now, parts: { ...now.parts, [key]: { rows: now.parts[key]?.rows ?? [], total: now.parts[key]?.total ?? 0, path, page, loading: true, error: null } } }));
      void load(path, page);
    },
    [load]
  );

  /** `withRows` = the last level; a first level of two only shows its sub-groups. */
  const toggle = useCallback(
    (path: GroupPath, withRows: boolean) => {
      const key = pathKey(path);
      if (opened.parts[key]) {
        setOpened((now) => {
          const parts = { ...now.parts };
          // With what was open below it.
          for (const [other, part] of Object.entries(parts)) if (path.every((step, i) => part.path[i] === step)) delete parts[other];
          return { ...now, parts };
        });
      } else if (withRows) open(path);
      else setOpened((now) => ({ ...now, parts: { ...now.parts, [key]: { path, page: 1, loading: false, error: null, rows: [], total: 0 } } }));
    },
    [open, opened.parts]
  );

  const loadMore = useCallback(
    async (key: string | null) => {
      const at = pathKey([key]);
      const had = opened.more[at]?.groups ?? [];
      const put = (value: MoreGroups) => setOpened((now) => (now.signature === signature && now.groups === groups ? { ...now, more: { ...now.more, [at]: value } } : now));
      put({ loading: true, error: null, groups: had });
      const read = loadSearchGroupsAction as (listKey: ListKey, view: string, request: SearchRequest) => ReturnType<typeof loadSearchGroupsAction>;
      const result = await settle(read(listKey, view, { search: toSearchInput(search), path: [key], page: 2 + had.length / MORE_GROUPS, pageSize: MORE_GROUPS }));
      if (!result) return put({ loading: false, error: tErrors("noReply"), groups: had });
      put(result.ok ? { loading: false, error: null, groups: [...had, ...result.data.groups] } : { loading: false, error: message(result), groups: had });
    },
    [groups, listKey, message, opened.more, search, signature, tErrors, view]
  );

  // Only what is under a header on screen. A group that is on another page of groups, or gone, must not lend its rows to "Select all".
  const parts = useMemo(() => {
    const headers = new Map(groups?.groups.map((g) => [g.key, g]));
    return Object.fromEntries(
      Object.entries(opened.parts).filter(([, { path }]) => {
        const header = headers.get(path[0]!);
        if (!header || path.length === 1) return Boolean(header);
        const parent = pathKey([path[0]!]);
        return Boolean(opened.parts[parent]) && [...(header.subGroups ?? []), ...(opened.more[parent]?.groups ?? [])].some((g) => g.key === path[1]);
      })
    );
  }, [groups, opened.parts, opened.more]);

  // The headers were read again (a saved change, a new page of groups): so are the rows under the open ones.
  const shown = useRef(groups);
  const latest = useRef({ parts, load });
  useEffect(() => {
    latest.current = { parts, load };
  }, [parts, load]);
  useEffect(() => {
    if (shown.current === groups) return;
    shown.current = groups;
    for (const part of Object.values(latest.current.parts)) {
      if (part.path.length === levels) void latest.current.load(part.path, part.page);
    }
  }, [groups, levels]);

  return { parts, more: opened.more, toggle, open, loadMore };
}
