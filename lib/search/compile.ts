/**
 * A checked search -> SQL. Pure (no connection), so tests read the SQL it makes. Every column comes from the list's own bindings;
 * what the user typed is only ever a bound parameter.
 */
import { sql, SQL } from "drizzle-orm";

import type { ListDef } from "./registry";
import { parseDateRange, splitGroupBy, type SearchRule, type SearchState } from "./state.ts";

/** `at` = a moment, read in the workspace's time zone; `on` = a calendar date. */
export type DateSql = { at: SQL } | { on: SQL };
export type FilterSql = (values: readonly string[], all: Readonly<Record<string, readonly string[]>>) => SQL;
/** `where` is for values that are worked out for the whole list at once instead of row by row. */
export type FieldSql = SQL | DateSql | { where: (test: (value: SQL) => SQL) => SQL };
/** `label` names the group from its rows, `lookup` from its key. Neither: the key is a code the screen translates. */
export type GroupSql = { key: SQL; label?: SQL; lookup?: (key: SQL) => SQL } | DateSql;

type ActiveFilters<D extends ListDef> = { [K in keyof D["filters"] as D["filters"][K] extends { inactive: true } ? never : K]: FilterSql | DateSql };
/** One binding for every name in the registry: a missing or extra one does not compile. */
export type ListBinding<D extends ListDef> = {
  from: SQL;
  /** Alias of the listed table in `from`; it has a `tenant_id`. */
  root: SQL;
  /** Its uuid columns that name one row; `id` when left out. */
  key?: readonly string[];
  base: SQL;
  /** Free-text search; `like` is the escaped pattern. */
  q?: (like: SQL, term: string) => SQL;
  filters: ActiveFilters<D>;
  fields: { [K in keyof D["fields"]]: FieldSql };
  groups: { [K in keyof D["groups"]]: GroupSql };
  sorts: { [K in keyof D["sorts"]]: SQL };
  /** Unique, so that pages never overlap. */
  tie: SQL;
  money?: { amount: SQL; currency: SQL; base?: { amount: SQL; currency: SQL } };
};
export type AnyBinding = {
  from: SQL;
  root: SQL;
  key?: readonly string[];
  base: SQL;
  q?: (like: SQL, term: string) => SQL;
  filters: Record<string, FilterSql | DateSql>;
  fields: Record<string, FieldSql>;
  groups: Record<string, GroupSql>;
  sorts: Record<string, SQL>;
  tie: SQL;
  money?: { amount: SQL; currency: SQL; base?: { amount: SQL; currency: SQL } };
};

export const likePattern = (v: string): string => `%${v.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

export const oneOf =
  (column: SQL): FilterSql =>
  (values) =>
    values.length === 1 ? sql`${column} = ${values[0]}` : sql`${column} in (${sql.join(values.map((v) => sql`${v}`), sql`, `)})`;
export const oneOfIds =
  (column: SQL): FilterSql =>
  (values) =>
    sql`${column} in (${sql.join(values.map((v) => sql`${v}::uuid`), sql`, `)})`;
/** Capitals and outer spaces do not count. */
export const oneOfTexts =
  (column: SQL): FilterSql =>
  (values) =>
    sql`lower(${column}) in (${sql.join(values.map((v) => sql`lower(${v})`), sql`, `)})`;
/** Each value has its own condition; any of them is enough. */
export const anyOf = (conditions: readonly SQL[]): SQL => (conditions.length === 1 ? conditions[0]! : sql`(${sql.join([...conditions], sql` or `)})`);
export const flagIs = (condition: SQL): FilterSql => () => condition;
/** Group key of free text. */
export const textKey = (column: SQL): SQL => sql`nullif(lower(btrim(${column})), '')`;

const isDateSql = (b: object): b is DateSql => !(b instanceof SQL) && ("at" in b || "on" in b);
const startOf = (d: SQL, tz: string) => sql`((${d})::timestamp at time zone ${tz}::text)`;

/** From the first day to the last, both included. */
function dayRange(d: DateSql, from: string | null, to: string | null, tz: string): SQL {
  const parts: SQL[] = [];
  if ("on" in d) {
    if (from) parts.push(sql`${d.on} >= ${from}::date`);
    if (to) parts.push(sql`${d.on} <= ${to}::date`);
  } else {
    if (from) parts.push(sql`${d.at} >= ${startOf(sql`${from}::date`, tz)}`);
    if (to) parts.push(sql`${d.at} < ${startOf(sql`${to}::date + 1`, tz)}`);
  }
  return sql.join(parts, sql` and `);
}

function dateRule(d: DateSql, rule: SearchRule, tz: string): SQL {
  const expr = "on" in d ? d.on : d.at;
  const [a, b] = Array.isArray(rule.value) ? rule.value : [rule.value ?? "", ""];
  const edge = (after: boolean) => ("on" in d ? sql`${a}::date + ${after ? 1 : 0}::integer` : startOf(sql`${a}::date + ${after ? 1 : 0}::integer`, tz));
  switch (rule.op) {
    case "is_empty":
      return sql`${expr} is null`;
    case "between":
      return dayRange(d, a, b, tz);
    case "eq":
      return dayRange(d, a, a, tz);
    case "gt":
      return sql`${expr} >= ${edge(true)}`;
    case "gte":
      return sql`${expr} >= ${edge(false)}`;
    case "lt":
      return sql`${expr} < ${edge(false)}`;
    case "lte":
      return sql`${expr} < ${edge(true)}`;
    default:
      throw new Error(`operator ${rule.op} on a date`);
  }
}

function valueTest(type: "text" | "number", rule: SearchRule): (v: SQL) => SQL {
  const [a, b] = Array.isArray(rule.value) ? rule.value : [rule.value ?? "", ""];
  if (type === "text") {
    switch (rule.op) {
      case "is_empty":
        return (v) => sql`nullif(btrim(${v}), '') is null`;
      case "contains":
        return (v) => sql`${v} ilike ${likePattern(a)}`;
      case "eq":
        return (v) => sql`lower(btrim(${v})) = lower(${a})`;
      case "neq":
        return (v) => sql`lower(btrim(${v})) is distinct from lower(${a})`;
      default:
        throw new Error(`operator ${rule.op} on a text`);
    }
  }
  switch (rule.op) {
    case "is_empty":
      return (v) => sql`${v} is null`;
    case "between":
      return (v) => sql`${v} between ${a}::numeric and ${b}::numeric`;
    case "eq":
      return (v) => sql`${v} = ${a}::numeric`;
    case "neq":
      return (v) => sql`${v} is distinct from ${a}::numeric`;
    case "gt":
      return (v) => sql`${v} > ${a}::numeric`;
    case "gte":
      return (v) => sql`${v} >= ${a}::numeric`;
    case "lt":
      return (v) => sql`${v} < ${a}::numeric`;
    case "lte":
      return (v) => sql`${v} <= ${a}::numeric`;
    default:
      throw new Error(`operator ${rule.op} on a number`);
  }
}

export function groupKey(binding: AnyBinding, entry: string, tz: string): { key: SQL; label: SQL | null; lookup: ((key: SQL) => SQL) | null; isDate: boolean } {
  const { field, bucket } = splitGroupBy(entry);
  const group = binding.groups[field]!;
  if (!isDateSql(group)) return { key: sql`(${group.key})::text`, label: group.label ?? null, lookup: group.lookup ?? null, isDate: false };
  const local = "on" in group ? sql`${group.on}::timestamp` : sql`(${group.at} at time zone ${tz}::text)`;
  return { key: sql`to_char(date_trunc(${bucket}::text, ${local}), 'YYYY-MM-DD')`, label: null, lookup: null, isDate: true };
}

/** Filters, rules, free text and (for the rows of an opened group) the group keys. Always starts with the list's own base condition.
 * RLS decides which workspace is read; it is named here as well because its policies cannot use the indexes, which start with it. */
export function searchWhere(def: ListDef, binding: AnyBinding, state: SearchState, tz: string, path: readonly (string | null)[] = []): SQL {
  const parts: SQL[] = [sql`${binding.root}.tenant_id = (select app.current_tenant_id())`, binding.base];
  if (state.q && binding.q) parts.push(binding.q(sql`${likePattern(state.q)}`, state.q));
  for (const [key, values] of Object.entries(state.filters)) {
    const filter = binding.filters[key]!;
    if (typeof filter === "function") {
      parts.push(filter(values, state.filters));
      continue;
    }
    const range = parseDateRange(values[0]!)!;
    parts.push(dayRange(filter, range.from, range.to, tz));
  }
  for (const rule of state.rules) {
    const field = binding.fields[rule.field]!;
    const type = def.fields[rule.field]!.type;
    if (type === "date") parts.push(dateRule(field as DateSql, rule, tz));
    else {
      const test = valueTest(type, rule);
      parts.push(field instanceof SQL ? test(field) : (field as { where: (t: typeof test) => SQL }).where(test));
    }
  }
  path.forEach((value, i) => parts.push(sql`${groupKey(binding, state.groupBy[i]!, tz).key} is not distinct from ${value}::text`));
  return sql.join(parts.map((p) => sql`(${p})`), sql` and `);
}

export function searchOrder(def: ListDef, binding: AnyBinding, state: SearchState): SQL {
  const { by, dir } = state.sort ?? def.defaultSort;
  // The default order is the one the indexes have, and its columns are never empty.
  const nulls = state.sort ? sql` nulls last` : sql``;
  return sql`order by ${binding.sorts[by]!} ${dir === "desc" ? sql`desc` : sql`asc`}${nulls}, ${binding.tie}`;
}

