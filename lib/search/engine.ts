import "server-only";

import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { can } from "@/lib/auth/rbac";
import type { DbTx } from "@/lib/db";
import type { MembershipRole } from "@/types";

import { groupKey, searchOrder, searchWhere, type AnyBinding, type ListBinding } from "./compile";
import type { DefOf, ListDef, ListKey, ViewOf } from "./registry";
import { listDef } from "./registry";
import { checkSearch, searchFromParams, SearchInputError, type SearchInput, type SearchState } from "./state";

/**
 * Runs a checked search inside the caller's tenant transaction. RLS decides which rows exist; the role (from the database, never
 * from the caller) decides which fields may be used and whether group totals are read at all.
 */
export type ListSource<Row extends Record<string, unknown> = Record<string, unknown>, Dto = unknown> = {
  listKey: ListKey;
  view: string;
  def: ListDef;
  binding: AnyBinding;
  /** `select ... from ...` with every join the bindings use. */
  select: (role: MembershipRole) => SQL;
  toDto: (row: Row, role: MembershipRole) => Dto;
  /** The list's own guarded read: verified session, role from the database, permission. */
  read: <T>(fn: (tx: DbTx, role: MembershipRole) => Promise<T>) => Promise<T>;
};

/** Checks at compile time that the registry and the SQL name the same things. */
export function defineList<K extends ListKey, V extends ViewOf<K>, Row extends Record<string, unknown>, Dto>(
  listKey: K,
  view: V,
  parts: { binding: ListBinding<DefOf<K, V> & ListDef> } & Pick<ListSource<Row, Dto>, "select" | "toDto" | "read">
): ListSource<Row, Dto> {
  return { ...parts, listKey, view, def: listDef(listKey, view)!, binding: parts.binding as AnyBinding };
}

const pageFields = {
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
  /** Keys of the opened group (and sub-group), in the order of groupBy. null = the group of rows without a value. */
  path: z.array(z.string().max(400).nullable()).max(2).default([]),
};
const requestSchema = z.object({ search: z.unknown(), ...pageFields }).strict();
export type SearchRequest = { search: SearchInput; page?: number; pageSize?: number; path?: (string | null)[] };
export type SearchPage<T> = { rows: T[]; total: number; page: number; pageSize: number };

/** `totalAmount` and `currency` exist only when the role may see money and all rows add up in one currency. */
export type SearchGroup = {
  /** Send back in `path` to open the group. null = rows without a value. Dates: first day of the period. */
  key: string | null;
  /** null = translate the key (status, channel, ...) or show "None". */
  label: string | null;
  count: number;
  totalAmount?: string;
  currency?: string;
  /** Two levels only: the largest ones; `subGroupCount` says how many there are. Read the rest with path = [key]. */
  subGroups?: SearchGroup[];
  subGroupCount?: number;
};
export type SearchGroups = { groups: SearchGroup[]; groupCount: number; /** Rows in all groups together. */ total: number; page: number; pageSize: number };

type Checked = { state: SearchState; page: number; pageSize: number; path: (string | null)[] };
function checkRequest(source: ListSource<never, unknown>, input: unknown, role: MembershipRole): Checked {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new SearchInputError("shape", (parsed.error.issues[0]?.path ?? []).join(".") || "request");
  const { search, ...rest } = parsed.data;
  const state = checkSearch(source.listKey, source.view, search ?? {}, role);
  if (rest.path.length > state.groupBy.length) throw new SearchInputError("unknown_group", "path");
  return { ...rest, state };
}

export async function searchTimeZone(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ timezone: string | null }>(sql`select timezone from public.tenants where id = app.current_tenant_id()`);
  return rows[0]?.timezone ?? "UTC";
}

/** The checked WHERE of a search, for exports: the same rows as the list. */
export async function searchCondition(tx: DbTx, source: ListSource<never, unknown>, search: unknown, role: MembershipRole): Promise<{ state: SearchState; where: SQL }> {
  const state = checkSearch(source.listKey, source.view, search, role);
  return { state, where: searchWhere(source.def, source.binding, state, await searchTimeZone(tx)) };
}

export async function searchRowsIn<Row extends Record<string, unknown>, Dto>(tx: DbTx, source: ListSource<Row, Dto>, input: SearchRequest, role: MembershipRole): Promise<SearchPage<Dto>> {
  const { state, page, pageSize, path } = checkRequest(source, input, role);
  const { binding, def } = source;
  const where = searchWhere(def, binding, state, await searchTimeZone(tx), path);
  const order = searchOrder(def, binding, state);
  const key = (binding.key ?? ["id"]).map((column) => sql`${binding.root}.${sql.identifier(column)}`);
  // The page is chosen first: some lists work out costs and stock for every row they select.
  const ids = await tx.execute<{ key: string[] }>(sql`select array[${sql.join(key, sql`, `)}]::text[] as key from ${binding.from} where ${where} ${order} limit ${pageSize} offset ${(page - 1) * pageSize}`);
  const total = await tx.execute<{ n: number }>(sql`select count(*)::int as n from ${binding.from} where ${where}`);
  const rows = ids.length
    ? await tx.execute<Row>(sql`${source.select(role)} where ${binding.base} and (${sql.join(key, sql`, `)}) in (${sql.join(ids.map((r) => sql`(${sql.join(r.key.map((v) => sql`${v}::uuid`), sql`, `)})`), sql`, `)}) ${order}`)
    : [];
  return { rows: rows.map((r) => source.toDto(r as unknown as Row, role)), total: total[0]?.n ?? 0, page, pageSize };
}

/** One page of rows: the whole search, or the rows of the group named by `path`. */
export function searchRows<Row extends Record<string, unknown>, Dto>(source: ListSource<Row, Dto>, input: SearchRequest): Promise<SearchPage<Dto>> {
  return source.read((tx, role) => searchRowsIn(tx, source, input, role));
}

const SUB_GROUPS = 100;
/** 0 = the whole list, 1 = a group, 2 = a sub-group of `parent`. `many` = how many groups there are at that level. */
type GroupRow = {
  part: number;
  parent: string | null;
  key: string | null;
  label: string | null;
  n: number;
  amount: string | null;
  base: string | null;
  many: number | null;
  currency: string | null;
  base_currency: string | null;
};

/**
 * Group headers over the whole filtered list, counted by PostgreSQL. With `path` = [key] the second level of that group. The counts
 * of all groups add up to `total`, which is the total of the ungrouped list.
 */
export async function searchGroupsIn(tx: DbTx, source: ListSource<never, unknown>, input: SearchRequest, role: MembershipRole): Promise<SearchGroups> {
  const { state, page, pageSize, path } = checkRequest(source, input, role);
  const level = path.length;
  if (level >= state.groupBy.length) throw new SearchInputError("unknown_group", "groupBy");
  const { binding, def } = source;
  const tz = await searchTimeZone(tx);
  const where = searchWhere(def, binding, state, tz, path);
  const money = def.money && can(role, def.money) ? binding.money : undefined;
  const first = groupKey(binding, state.groupBy[level]!, tz);
  const next = state.groupBy[level + 1];
  const second = next ? groupKey(binding, next, tz) : null;
  const none = sql`null::text`;
  const named = (g: typeof first, key: SQL, fallback: SQL) => (g.lookup ? sql`case when ${key} is not null then ${g.lookup(key)} end` : fallback);
  const order = (g: typeof first) => (g.isDate ? sql`r.key desc nulls last` : sql`count(*) desc, r.key nulls last`);
  const sums = sql`count(*)::int as n, sum(r.amount)::text as amount, sum(r.base)::text as base`;
  // One statement, so the list is read once and every number comes from the same moment.
  const rows = await tx.execute<GroupRow>(sql`
    with r as materialized (
      select ${first.key} as key, ${first.label ?? none} as label, ${second?.key ?? none} as sub_key, ${second?.label ?? none} as sub_label,
        ${money?.amount ?? sql`null::numeric`} as amount, ${money ? sql`${money.currency}::text` : none} as currency,
        ${money?.base?.amount ?? sql`null::numeric`} as base, ${money?.base ? sql`${money.base.currency}::text` : none} as base_currency
      from ${binding.from} where ${where}
    ), g as (
      select r.key, min(r.label) as label, ${sums}, count(*) over ()::int as many, row_number() over (order by ${order(first)}) as rank
      from r group by r.key order by rank limit ${pageSize} offset ${(page - 1) * pageSize}
    ), s as (
      select r.parent, r.key, min(r.label) as label, ${sums}, count(*) over (partition by r.parent)::int as many,
        row_number() over (partition by r.parent order by ${order(second ?? first)}) as rank
      from (select g.key as parent, r.sub_key as key, r.sub_label as label, r.amount, r.base from r join g on g.key is not distinct from r.key where ${second !== null}::boolean) r
      group by r.parent, r.key
    )
    select 0 as part, null::text as parent, null::text as key, null::text as label, count(*)::int as n, null::text as amount, null::text as base, null::integer as many,
      case when count(distinct r.currency) = 1 and count(r.currency) = count(*) then min(r.currency) end as currency,
      case when count(distinct r.base_currency) = 1 and count(r.base_currency) = count(*) and count(r.base) = count(*) then min(r.base_currency) end as base_currency,
      0::bigint as rank
    from r
    union all
    select 1, null, g.key, ${named(first, sql`g.key`, sql`g.label`)}, g.n, g.amount, g.base, g.many, null, null, g.rank from g
    union all
    select 2, s.parent, s.key, ${second ? named(second, sql`s.key`, sql`s.label`) : none}, s.n, s.amount, s.base, s.many, null, null, s.rank from s where s.rank <= ${SUB_GROUPS}
    order by part, rank`);

  const all = rows.find((r) => r.part === 0)!;
  const show = all.currency ? { column: "amount" as const, currency: all.currency } : all.base_currency ? { column: "base" as const, currency: all.base_currency } : null;
  const toGroup = (r: GroupRow): SearchGroup => {
    const sum = show && r[show.column];
    return { key: r.key, label: r.label, count: r.n, ...(show && sum !== null ? { totalAmount: sum, currency: show.currency.trim() } : {}) };
  };
  const headers = rows.filter((r) => r.part === 1);
  const groups = headers.map((header) => {
    const group = toGroup(header);
    if (!second) return group;
    const own = rows.filter((r) => r.part === 2 && r.parent === header.key);
    return { ...group, subGroups: own.map(toGroup), subGroupCount: own[0]?.many ?? 0 };
  });
  return { groups, groupCount: headers[0]?.many ?? 0, total: all.n, page, pageSize };
}

export function searchGroups(source: ListSource<never, unknown>, input: SearchRequest): Promise<SearchGroups> {
  return source.read((tx, role) => searchGroupsIn(tx, source, input, role));
}

/** For the action log: the search text and filters an export used, and which rules, without the values typed into them. */
export function searchForAudit(state: SearchState): Record<string, unknown> {
  return {
    q: state.q ?? "",
    ...Object.fromEntries(Object.entries(state.filters).map(([k, v]) => [k, v.join(", ")])),
    ...(state.rules.length ? { rules: state.rules.map((r) => `${r.field} ${r.op}`) } : {}),
  };
}

/** The request behind the older list functions, whose filters have the same names as the URL parameters. */
export function requestFromParams(
  source: ListSource<never, unknown>,
  raw: object,
  options: { lenient?: boolean; maxPageSize?: number } = {}
): SearchRequest {
  const { page, pageSize } = raw as { page?: unknown; pageSize?: unknown };
  const count = (v: unknown, fallback: number, max: number) => Math.min(Math.max(Math.trunc(Number(v ?? fallback)) || fallback, 1), max);
  return {
    search: searchFromParams(source.listKey, source.view, raw, options),
    page: count(page, 1, 10_000),
    pageSize: count(pageSize, 25, options.maxPageSize ?? 100),
  };
}
