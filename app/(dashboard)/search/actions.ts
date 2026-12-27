"use server";

import { revalidatePath } from "next/cache";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { can } from "@/lib/auth/rbac";
import { assertFresh, catalogFailure, CATALOG_WRITERS, invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import type { DbTx } from "@/lib/db";
import type { ActionFailure, ActionResult, ActionResultWith } from "@/lib/db/errors";
import { withSessionTenant } from "@/lib/db/pool";
import { searchGroups, searchRows, type SearchGroups, type SearchPage, type SearchRequest } from "@/lib/search/engine";
import { searchFailure } from "@/lib/search/errors";
import { listSource, type SearchRow } from "@/lib/search/lists";
import { LIST_KEYS, LISTS, type ListKey, type ViewOf } from "@/lib/search/registry";
import {
  savedSearchCreateSchema, savedSearchDefaultSchema, savedSearchDeleteSchema, savedSearchUpdateSchema,
  type SavedSearchCreateInput, type SavedSearchDefaultInput, type SavedSearchDeleteInput, type SavedSearchUpdateInput,
} from "@/lib/search/saved-search-schemas";
import { listPermission, listSavedSearches, SAVED_SEARCH_COLUMNS, savedView, type SavedSearch, type SavedSearchRow } from "@/lib/search/saved-searches";
import { checkSearch, toSearchInput, type SearchState } from "@/lib/search/state";
import { TENANT_ROLES, type MembershipRole } from "@/types";

const targetSchema = z.object({ listKey: z.enum(LIST_KEYS), view: z.string().min(1).max(40) });
const BAD_LIST: ActionFailure = { ok: false, error: "invalid_input", fieldErrors: { listKey: ["invalid"] } };

const failed = (err: unknown, context: string): ActionFailure => searchFailure(err) ?? catalogFailure(err, context);
const refuse = (code: "42501" | "OM002", message: string) => Object.assign(new Error(message), { code });

// ---------------------------------------------------------------------------
// Lists: group headers, and the rows of an opened group
// ---------------------------------------------------------------------------
async function runList<T>(listKey: unknown, view: unknown, context: string, run: (source: ReturnType<typeof listSource>) => Promise<T>): Promise<ActionResultWith<T>> {
  const target = targetSchema.safeParse({ listKey, view });
  const guard = await guardTenantAction(target.success ? listPermission(target.data.listKey, target.data.view) : null, context);
  if (!guard.ok) return guard.failure;
  if (!target.success) return BAD_LIST;
  try {
    return { ok: true, data: await run(listSource(target.data.listKey, target.data.view)) };
  } catch (err) {
    return failed(err, context);
  }
}

/** Group headers of the whole filtered list. With `path: [key]`, the second level of that group. */
export async function loadSearchGroupsAction<K extends ListKey>(listKey: K, view: ViewOf<K>, request: SearchRequest): Promise<ActionResultWith<SearchGroups>> {
  return runList(listKey, view, "search.groups", (source) => searchGroups(source, request));
}

/** One page of the list, or of the group named by `path`, with the list's own filters, rules and sort. */
export async function loadSearchRowsAction<K extends ListKey, V extends ViewOf<K>>(
  listKey: K,
  view: V,
  request: SearchRequest
): Promise<ActionResultWith<SearchPage<SearchRow<K, V>>>> {
  return runList(listKey, view, "search.rows", async (source) => (await searchRows(source, request)) as SearchPage<SearchRow<K, V>>);
}

// ---------------------------------------------------------------------------
// Favourites
// ---------------------------------------------------------------------------
export async function listSavedSearchesAction(listKey: ListKey): Promise<ActionResultWith<SavedSearch[]>> {
  const key = z.enum(LIST_KEYS).safeParse(listKey);
  const guard = await guardTenantAction(key.success ? listPermission(key.data) : null, "saved_search.list");
  if (!guard.ok) return guard.failure;
  if (!key.success) return BAD_LIST;
  try {
    return { ok: true, data: await listSavedSearches(key.data) };
  } catch (err) {
    return failed(err, "saved_search.list");
  }
}

/** Sharing puts a favourite in front of the whole workspace. Checked again by the trigger and the insert policy of migration 042. */
function assertMayShare(role: MembershipRole): void {
  if (!(CATALOG_WRITERS as readonly MembershipRole[]).includes(role)) throw refuse("42501", "Only managers can share favourites");
}

/** Managers read the log: the name and content of a private favourite stay out of it. */
const logged = (listKey: ListKey, view: string, name: string, isShared: boolean) => ({ list: listKey, view, ...(isShared ? { name } : {}) });

const parts = (s: SearchState) => ({ filters: Object.keys(s.filters).length, rules: s.rules.length, group_by: s.groupBy.length });

export async function saveSavedSearchAction(input: SavedSearchCreateInput): Promise<ActionResultWith<{ id: string }>> {
  const parsed = savedSearchCreateSchema.safeParse(input);
  const guard = await guardTenantAction(parsed.success ? listPermission(parsed.data.listKey, parsed.data.view) : null, "saved_search.create");
  if (!guard.ok) return guard.failure;
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const id = await withSessionTenant(guard.session, async (tx) => {
      const role = await requireRoleLocked(tx, TENANT_ROLES);
      if (!can(role, listPermission(v.listKey, v.view))) throw refuse("42501", "List not permitted");
      if (v.isShared) assertMayShare(role);
      const search = checkSearch(v.listKey, v.view, v.search, role);
      await lockOwn(tx, v.listKey);
      const rows = await tx.execute<{ id: string }>(sql`
        insert into public.saved_searches (tenant_id, owner_user_id, list_key, name, search_json, is_shared, is_default)
        values (app.current_tenant_id(), app.current_app_user_id(), ${v.listKey}, ${v.name}, ${JSON.stringify(toSearchInput(search))}::jsonb, ${v.isShared}, ${v.isDefault})
        returning id`);
      const created = rows[0]!.id;
      await logAction(tx, {
        action: AUDIT_ACTIONS.savedSearchCreated,
        entityType: "saved_search",
        entityId: created,
        summary: v.isShared ? `Shared the favourite "${v.name}"` : "Saved a private favourite",
        after: { isShared: v.isShared, isDefault: v.isDefault },
        metadata: { ...logged(v.listKey, v.view, v.name, v.isShared), ...parts(search) },
      });
      return created;
    });
    revalidatePath(LISTS[v.listKey].path);
    return { ok: true, data: { id } };
  } catch (err) {
    return failed(err, "saved_search.create");
  }
}

/** The user's favourites of one list, locked in one order, so that two tabs that change the default wait for each other. */
async function lockOwn(tx: DbTx, listKey: ListKey): Promise<void> {
  await tx.execute(sql`
    select id from public.saved_searches where tenant_id = app.current_tenant_id() and owner_user_id = app.current_app_user_id() and list_key = ${listKey}
    order by id for update`);
}

/** The favourite as the caller may change it: unseen (RLS) = not_found, a colleague's = forbidden. */
async function loadForChange(tx: DbTx, id: string, expectedUpdatedAt: string, options: { orShared?: boolean } = {}): Promise<{ row: SavedSearchRow; role: MembershipRole; view: string }> {
  const role = await requireRoleLocked(tx, TENANT_ROLES);
  const read = async () => (await tx.execute<SavedSearchRow>(sql`select ${SAVED_SEARCH_COLUMNS} from public.saved_searches s where s.id = ${id}::uuid and s.tenant_id = app.current_tenant_id()`))[0];
  const seen = await read();
  if (!seen) throw refuse("OM002", "Favourite not found");
  const view = savedView(seen.search_json);
  if (!can(role, listPermission(seen.list_key, view))) throw refuse("42501", "List not permitted");
  if (!seen.is_owner && !(options.orShared && role === "tenant_admin")) throw refuse("42501", "Only the owner can change a favourite");
  await lockOwn(tx, seen.list_key);
  const row = await read();
  if (!row) throw refuse("OM002", "Favourite not found");
  assertFresh(row.updated_at, expectedUpdatedAt);
  return { row, role, view };
}

export async function updateSavedSearchAction(input: SavedSearchUpdateInput): Promise<ActionResult> {
  const guard = await guardTenantAction(null, "saved_search.update");
  if (!guard.ok) return guard.failure;
  const parsed = savedSearchUpdateSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const listKey = await withSessionTenant(guard.session, async (tx) => {
      const { row, role, view: oldView } = await loadForChange(tx, v.id, v.expectedUpdatedAt);
      const isShared = v.isShared ?? row.is_shared;
      const name = v.name ?? row.name;
      if (isShared && (!row.is_shared || v.search !== undefined || name !== row.name)) assertMayShare(role);
      const view = v.search?.view ?? oldView;
      if (!can(role, listPermission(row.list_key, view))) throw refuse("42501", "List not permitted");
      const search = v.search === undefined ? null : checkSearch(row.list_key, view, v.search, role);
      await tx.execute(sql`
        update public.saved_searches set name = ${name}, is_shared = ${isShared}
          ${search ? sql`, search_json = ${JSON.stringify(toSearchInput(search))}::jsonb` : sql``}
        where id = ${v.id}::uuid and tenant_id = app.current_tenant_id()`);
      const known = isShared || row.is_shared;
      await logAction(tx, {
        action: AUDIT_ACTIONS.savedSearchUpdated,
        entityType: "saved_search",
        entityId: v.id,
        summary:
          isShared !== row.is_shared ? (isShared ? `Shared the favourite "${name}"` : `Stopped sharing the favourite "${row.name}"`) : known ? `Changed the shared favourite "${row.name}"` : "Changed a private favourite",
        // A name given after sharing stopped is private again.
        before: { isShared: row.is_shared, ...(row.is_shared && isShared ? { name: row.name } : {}) },
        after: { isShared, ...(row.is_shared && isShared ? { name } : {}) },
        metadata: { ...logged(row.list_key, view, isShared ? name : row.name, known), renamed: name !== row.name, search_changed: search !== null, ...(search ? parts(search) : {}) },
      });
      return row.list_key;
    });
    revalidatePath(LISTS[listKey].path);
    return { ok: true };
  } catch (err) {
    return failed(err, "saved_search.update");
  }
}

/** Opens the list with this favourite from now on, instead of the previous one; `isDefault: false` = with none. */
export async function setDefaultSavedSearchAction(input: SavedSearchDefaultInput): Promise<ActionResult> {
  const guard = await guardTenantAction(null, "saved_search.default");
  if (!guard.ok) return guard.failure;
  const parsed = savedSearchDefaultSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const listKey = await withSessionTenant(guard.session, async (tx) => {
      const { row, view } = await loadForChange(tx, v.id, v.expectedUpdatedAt);
      // Migration 042 clears the previous default in the same statement.
      await tx.execute(sql`update public.saved_searches set is_default = ${v.isDefault} where id = ${v.id}::uuid and tenant_id = app.current_tenant_id()`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.savedSearchDefaultSet,
        entityType: "saved_search",
        entityId: v.id,
        summary: v.isDefault ? "Set a favourite as the start of a list" : "Removed the favourite a list starts with",
        before: { isDefault: row.is_default },
        after: { isDefault: v.isDefault },
        metadata: logged(row.list_key, view, row.name, row.is_shared),
      });
      return row.list_key;
    });
    revalidatePath(LISTS[listKey].path);
    return { ok: true };
  } catch (err) {
    return failed(err, "saved_search.default");
  }
}

/** The user's own favourite; a workspace admin may also delete a shared one. */
export async function deleteSavedSearchAction(input: SavedSearchDeleteInput): Promise<ActionResult> {
  const guard = await guardTenantAction(null, "saved_search.delete");
  if (!guard.ok) return guard.failure;
  const parsed = savedSearchDeleteSchema.safeParse(input);
  if (!parsed.success) return invalidInput(parsed.error);
  const v = parsed.data;
  try {
    const listKey = await withSessionTenant(guard.session, async (tx) => {
      const { row, view } = await loadForChange(tx, v.id, v.expectedUpdatedAt, { orShared: true });
      const gone = await tx.execute<{ id: string }>(sql`delete from public.saved_searches where id = ${v.id}::uuid and tenant_id = app.current_tenant_id() returning id`);
      if (!gone.length) throw refuse("OM002", "Favourite not found");
      await logAction(tx, {
        action: AUDIT_ACTIONS.savedSearchDeleted,
        entityType: "saved_search",
        entityId: v.id,
        summary: row.is_shared ? `Deleted the shared favourite "${row.name}"${row.is_owner ? "" : " of a colleague"}` : "Deleted a private favourite",
        before: { isShared: row.is_shared, isDefault: row.is_default },
        metadata: { ...logged(row.list_key, view, row.name, row.is_shared), own: row.is_owner },
      });
      return row.list_key;
    });
    revalidatePath(LISTS[listKey].path);
    return { ok: true };
  } catch (err) {
    return failed(err, "saved_search.delete");
  }
}
