import "server-only";

import { redirect } from "next/navigation";

import type { RawSearchParams } from "@/lib/filter-input";
import type { MembershipRole } from "@/types";

import { requestFromParams, searchGroups, searchRows, type ListSource, type SearchGroups } from "./engine";
import { defaultSearch } from "./saved-searches";
import { checkSearch, SearchForbiddenError, SearchInputError, searchToParams, type SearchState } from "./state";
import { isBareList } from "./ui";
import type { ListKey } from "./registry";

/** One list as its page draws it. Grouped: `groups` holds the headers, `rows` is empty and `total` counts the rows in all groups. */
export type ListPage<T> = {
  listKey: ListKey;
  view: string;
  role: MembershipRole;
  search: SearchState;
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
  groups: SearchGroups | null;
};
export type ListRefusal = "invalid" | "forbidden";
export type ListResult<T> = { list: ListPage<T>; refused: null } | { list: null; refused: ListRefusal };

type Options = {
  role: MembershipRole;
  /** Lists that always ignored a filter value they did not know. */
  lenient?: boolean;
  defaultPageSize?: number;
  maxPageSize?: number;
};

/** What a refused link says instead of the list, or the error itself when it is about something else. */
export function refusalOf(err: unknown): ListRefusal {
  if (err instanceof SearchForbiddenError) return "forbidden";
  if (err instanceof SearchInputError) return "invalid";
  throw err;
}

/**
 * The list behind a page's URL: its rows, or its group headers when it is grouped. `role` is the session's and only decides what is
 * drawn; the reads take the role from the database again.
 */
export async function loadList<Row extends Record<string, unknown>, Dto>(source: ListSource<Row, Dto>, raw: RawSearchParams, options: Options): Promise<ListResult<Dto>> {
  try {
    const request = requestFromParams(source, { ...raw, pageSize: raw.pageSize || options.defaultPageSize }, options);
    const search = checkSearch(source.listKey, source.view, request.search, options.role);
    const base = { listKey: source.listKey, view: source.view, role: options.role, search };
    if (search.groupBy.length) {
      let groups = await searchGroups(source, request);
      if (!groups.groups.length && groups.total > 0) groups = await searchGroups(source, { ...request, page: 1 });
      return { list: { ...base, rows: [], total: groups.total, page: groups.page, pageSize: groups.pageSize, groups }, refused: null };
    }
    let found = await searchRows(source, request);
    // A page after the last one: rows were removed, or an old link. Show the last page that has any.
    if (!found.rows.length && found.total > 0) found = await searchRows(source, { ...request, page: Math.ceil(found.total / found.pageSize) });
    return { list: { ...base, ...found, groups: null }, refused: null };
  } catch (err) {
    return { list: null, refused: refusalOf(err) };
  }
}

/**
 * Opens a list from the menu with the user's default favourite, as a URL of its own: the chips, the export and Back then treat it
 * like any other search. A URL that asks for anything is left alone.
 */
export async function openDefault(listKey: ListKey, view: string, raw: RawSearchParams, path: string): Promise<void> {
  if (!isBareList(raw)) return;
  const search = await defaultSearch(listKey, view);
  if (!search) return;
  const params = searchToParams(listKey, search);
  if (!params.size) return;
  for (const [key, v] of Object.entries(raw)) if (typeof v === "string" && v) params.set(key, v);
  redirect(`${path}?${params.toString()}`);
}
