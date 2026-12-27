import "server-only";

import { sql } from "drizzle-orm";

import { can, ForbiddenError, type Permission } from "@/lib/auth/rbac";
import { withTenant, type DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { isMembershipRole, type MembershipRole } from "@/types";

import { listDef, LISTS, type ListDef, type ListKey } from "./registry";
import { checkSearch, SearchForbiddenError, SearchInputError, type SearchState } from "./state";

export type SavedSearch = {
  id: string;
  listKey: ListKey;
  view: string;
  name: string;
  /** null = it can't be opened; `blocked` says why. Its content is not sent. */
  search: SearchState | null;
  /** forbidden = uses a field this role may not see; outdated = uses something the list no longer has. */
  blocked: "forbidden" | "outdated" | null;
  isOwner: boolean;
  /** Who shared it; null on the user's own. */
  ownerName: string | null;
  isShared: boolean;
  /** Only ever true on the user's own: a colleague's start page is theirs. */
  isDefault: boolean;
  canEdit: boolean;
  canDelete: boolean;
  updatedAt: string;
};

export type SavedSearchRow = {
  id: string;
  list_key: ListKey;
  name: string;
  search_json: unknown;
  is_shared: boolean;
  is_default: boolean;
  is_owner: boolean;
  owner_name: string | null;
  updated_at: DbTimestamp;
};

export const SAVED_SEARCH_COLUMNS = sql`
  s.id, s.list_key, s.name, s.search_json, s.is_shared, s.is_default, s.owner_user_id = app.current_app_user_id() as is_owner, s.updated_at`;

/** `view` is stored inside the search, so a favourite of CRM deals never opens on leads. */
export function savedView(search: unknown): string {
  const view = typeof search === "object" && search !== null ? (search as { view?: unknown }).view : undefined;
  return typeof view === "string" ? view : "main";
}

/** What opens the list. A table the list no longer has counts as its first one. */
export function listPermission(listKey: ListKey, view?: string): Permission {
  const def = (view !== undefined && listDef(listKey, view)) || Object.values<ListDef>(LISTS[listKey].views)[0]!;
  return def.permission;
}

function toSavedSearch(row: SavedSearchRow, role: MembershipRole): SavedSearch {
  const view = savedView(row.search_json);
  let search: SearchState | null = null;
  let blocked: SavedSearch["blocked"] = null;
  try {
    search = checkSearch(row.list_key, view, row.search_json, role);
  } catch (err) {
    if (err instanceof SearchForbiddenError) blocked = "forbidden";
    else if (err instanceof SearchInputError) blocked = "outdated";
    else throw err;
  }
  return {
    id: row.id,
    listKey: row.list_key,
    view,
    name: row.name,
    search,
    blocked,
    isOwner: row.is_owner,
    ownerName: row.is_owner ? null : row.owner_name,
    isShared: row.is_shared,
    isDefault: row.is_owner && row.is_default,
    canEdit: row.is_owner,
    canDelete: row.is_owner || (row.is_shared && role === "tenant_admin"),
    updatedAt: toIso(row.updated_at),
  };
}

/** The user's own favourites of a list and those shared in the workspace (RLS returns no others), the user's own first. */
export async function listSavedSearchesIn(tx: DbTx, listKey: ListKey, role: MembershipRole): Promise<SavedSearch[]> {
  const rows = await tx.execute<SavedSearchRow>(sql`
    select ${SAVED_SEARCH_COLUMNS}, u.full_name as owner_name
    from public.saved_searches s left join public.users u on u.id = s.owner_user_id
    where s.tenant_id = app.current_tenant_id() and s.list_key = ${listKey}
    order by is_owner desc, lower(s.name), s.id
    limit 500`);
  return rows.map((r) => toSavedSearch(r, role)).filter((s) => can(role, listPermission(listKey, s.view)));
}

/** What the user opens this list with; null = nothing, or a favourite the role or the list no longer allows. */
export async function defaultSearch(listKey: ListKey, view: string): Promise<SearchState | null> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<SavedSearchRow & { role: string | null }>(sql`
      select ${SAVED_SEARCH_COLUMNS}, null::text as owner_name, app.current_role() as role from public.saved_searches s
      where s.tenant_id = app.current_tenant_id() and s.owner_user_id = app.current_app_user_id() and s.list_key = ${listKey} and s.is_default`);
    const row = rows[0];
    if (!row || !isMembershipRole(row.role)) return null;
    const saved = toSavedSearch(row, row.role);
    return saved.view === view ? saved.search : null;
  });
}

export async function listSavedSearches(listKey: ListKey): Promise<SavedSearch[]> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{ role: string | null }>(sql`select app.current_role() as role`);
    const role = rows[0]?.role;
    if (!isMembershipRole(role) || !can(role, listPermission(listKey))) throw new ForbiddenError(listPermission(listKey));
    return listSavedSearchesIn(tx, listKey, role);
  });
}
