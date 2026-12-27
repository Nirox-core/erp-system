/**
 * One search of a list: how it is written in the URL, checked, and shown as chips. Client-safe.
 * `checkSearch` is the only way in: every query, export and saved search runs it on the server with the role from the database.
 */
import { z } from "zod";

import { can } from "../auth/rbac.ts";
import type { RawSearchParams } from "../filter-input";
import type { MembershipRole } from "../../types";
import { DATE_BUCKETS, listDef, type DateBucket, type FieldType, type FilterDef, type ListDef, type ListKey } from "./registry.ts";

export const MAX_RULES = 10;
export const MAX_GROUPS = 2;
export const MAX_FILTER_VALUES = 50;
export const RULE_OPS = ["contains", "eq", "neq", "gt", "gte", "lt", "lte", "between", "is_empty"] as const;
export type RuleOp = (typeof RULE_OPS)[number];
export const OPS_BY_TYPE: Record<FieldType, readonly RuleOp[]> = {
  text: ["contains", "eq", "neq", "is_empty"],
  number: ["eq", "neq", "gt", "gte", "lt", "lte", "between", "is_empty"],
  date: ["eq", "gt", "gte", "lt", "lte", "between", "is_empty"],
};

const name = z.string().min(1).max(40);
const value = z.string().max(200);
const ruleSchema = z.object({ field: name, op: z.enum(RULE_OPS), value: z.union([value, z.tuple([value, value])]).optional() }).strict();
/** The stored and posted shape (saved_searches.search_json). */
export const searchInputSchema = z
  .object({
    view: name.optional(),
    q: z.string().trim().max(200).optional(),
    filters: z.record(name, z.array(value).min(1).max(MAX_FILTER_VALUES)).default({}),
    rules: z.array(ruleSchema).max(MAX_RULES).default([]),
    /** `status`, or `orderDate:month` for dates. */
    groupBy: z.array(name).max(MAX_GROUPS).default([]),
    sort: z.object({ by: name, dir: z.enum(["asc", "desc"]) }).strict().optional(),
  })
  .strict();
export type SearchInput = z.input<typeof searchInputSchema>;
export type SearchRule = z.infer<typeof ruleSchema>;
export type SearchGroupBy = { field: string; bucket: DateBucket | null };
export type SearchState = {
  view: string;
  q: string | null;
  filters: Record<string, string[]>;
  rules: SearchRule[];
  groupBy: string[];
  sort: { by: string; dir: "asc" | "desc" } | null;
};

export type SearchProblem =
  | "shape" | "too_many_rules" | "unknown_view" | "unknown_field" | "unknown_operator" | "invalid_value" | "unknown_group" | "duplicate_group" | "unknown_sort";

/** `path` says where: `filters.status`, `rules.2`, `groupBy.0`, `sort`. */
export class SearchInputError extends Error {
  readonly problem: SearchProblem;
  readonly path: string;
  constructor(problem: SearchProblem, path: string) {
    super(`Search refused: ${problem} at ${path}`);
    this.name = "SearchInputError";
    this.problem = problem;
    this.path = path;
  }
}
/** The role may not see the field, so it may not filter, sort or group by it either: the answer would give the value away. */
export class SearchForbiddenError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`Search refused: hidden field at ${path}`);
    this.name = "SearchForbiddenError";
    this.path = path;
  }
}

// ---------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------
const NUMBER = /^-?\d{1,14}(\.\d{1,4})?$/;
const isDate = (v: string) => z.iso.date().safeParse(v).success && v >= "1900" && v < "2200";
const own = <T>(map: Record<string, T>, key: string): T | undefined => (Object.hasOwn(map, key) ? map[key] : undefined);

/** `2026-01-01..2026-01-31`; either end may be missing. */
export function parseDateRange(v: string): { from: string | null; to: string | null } | null {
  const parts = v.split("..");
  if (parts.length !== 2) return null;
  const [from, to] = parts as [string, string];
  if ((!from && !to) || (from && !isDate(from)) || (to && !isDate(to)) || (from && to && from > to)) return null;
  return { from: from || null, to: to || null };
}

/** The value as it is stored and queried, or null when the filter does not take it. */
function cleanValue(def: FilterDef, raw: string): string | null {
  const v = raw.trim();
  switch (def.kind) {
    case "enum":
      return def.values.includes(v) ? v : null;
    case "code":
      return def.pattern.test(v) ? v : null;
    case "uuid":
      return z.guid().safeParse(v).success ? v.toLowerCase() : null;
    case "text":
      return v.length >= 1 && v.length <= 120 ? v : null;
    case "flag":
      return v === "true" ? v : null;
    case "date":
      return parseDateRange(v) ? v : null;
  }
}

export function splitGroupBy(entry: string): SearchGroupBy {
  const at = entry.indexOf(":");
  if (at < 0) return { field: entry, bucket: null };
  return { field: entry.slice(0, at), bucket: entry.slice(at + 1) as DateBucket };
}

function checkRule(def: ListDef, rule: SearchRule, path: string): SearchRule {
  const field = own(def.fields, rule.field);
  if (!field) throw new SearchInputError("unknown_field", path);
  if (!OPS_BY_TYPE[field.type].includes(rule.op)) throw new SearchInputError("unknown_operator", path);
  if (rule.op === "is_empty") {
    if (rule.value !== undefined) throw new SearchInputError("invalid_value", path);
    return { field: rule.field, op: rule.op };
  }
  const values = (Array.isArray(rule.value) ? rule.value : [rule.value ?? ""]).map((v) => v.trim());
  if ((rule.op === "between") !== Array.isArray(rule.value)) throw new SearchInputError("invalid_value", path);
  const fits = field.type === "number" ? (v: string) => NUMBER.test(v) : field.type === "date" ? isDate : (v: string) => v !== "";
  if (!values.every(fits)) throw new SearchInputError("invalid_value", path);
  if (rule.op !== "between") return { field: rule.field, op: rule.op, value: values[0]! };
  const [a, b] = values as [string, string];
  const swapped = field.type === "date" ? a > b : Number(a) > Number(b);
  return { field: rule.field, op: rule.op, value: swapped ? [b, a] : [a, b] };
}

/**
 * The canonical search, or a typed refusal; nothing is ever dropped silently. `role` null skips the hidden-field check and is for
 * the browser only (it draws what it was given).
 */
export function checkSearch(listKey: ListKey, view: string, input: unknown, role: MembershipRole | null): SearchState {
  const def = listDef(listKey, view);
  if (!def) throw new SearchInputError("unknown_view", "view");
  const parsed = searchInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const at = (issue?.path ?? []).join(".") || "search";
    const problem = at === "rules" && issue?.code === "too_big" ? "too_many_rules" : /^rules\.\d+\.op$/.test(at) ? "unknown_operator" : "shape";
    throw new SearchInputError(problem, at);
  }
  const s = parsed.data;
  if (s.view !== undefined && s.view !== view) throw new SearchInputError("unknown_view", "view");

  // A hidden name is refused before anything else about it is said, whatever part of the search it is in.
  const hidden = (field: string) =>
    role !== null &&
    [own(def.filters, field), own(def.fields, field), own(def.groups, field), own(def.sorts, field)].some((d) => d?.needs && !can(role, d.needs));
  const allow = (field: string, path: string) => {
    if (hidden(field)) throw new SearchForbiddenError(path);
  };

  const filters: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(s.filters)) {
    const path = `filters.${key}`;
    allow(key, path);
    const filter = own(def.filters, key);
    if (!filter || filter.inactive) throw new SearchInputError("unknown_field", path);
    const clean = values.map((v) => cleanValue(filter, v));
    if (clean.includes(null) || (filter.kind === "date" && clean.length > 1)) throw new SearchInputError("invalid_value", path);
    filters[key] = [...new Set(clean as string[])];
  }
  const rules = s.rules.map((rule, i) => {
    allow(rule.field, `rules.${i}`);
    return checkRule(def, rule, `rules.${i}`);
  });
  s.groupBy.forEach((entry, i) => {
    const { field, bucket } = splitGroupBy(entry);
    allow(field, `groupBy.${i}`);
    const group = own(def.groups, field);
    if (!group || (group.kind === "date" ? !DATE_BUCKETS.includes(bucket as DateBucket) : entry.includes(":"))) {
      throw new SearchInputError("unknown_group", `groupBy.${i}`);
    }
    if (s.groupBy.indexOf(entry) !== i) throw new SearchInputError("duplicate_group", `groupBy.${i}`);
  });
  if (s.sort) {
    allow(s.sort.by, "sort");
    if (!own(def.sorts, s.sort.by)) throw new SearchInputError("unknown_sort", "sort");
  }
  return { view, q: s.q || null, filters, rules, groupBy: s.groupBy, sort: s.sort ?? null };
}

/** The state in the shape that is stored and sent: checkSearch accepts it again. */
export const toSearchInput = (s: SearchState): SearchInput => ({
  view: s.view, ...(s.q ? { q: s.q } : {}), filters: s.filters, rules: s.rules, groupBy: s.groupBy, ...(s.sort ? { sort: s.sort } : {}),
});

export const isEmptySearch = (s: SearchState): boolean => !s.q && !s.rules.length && !Object.keys(s.filters).length;

// ---------------------------------------------------------------------------
// URL
// ---------------------------------------------------------------------------
const asList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).flatMap((x) => (typeof x === "string" ? [x] : typeof x === "number" || x === true ? [String(x)] : [])).filter((x) => x.trim() !== "");

const FLAG_ON = new Set(["true", "1"]);

function readRule(text: string): unknown {
  const [field = "", op = "", ...rest] = text.split(":");
  if (op === "is_empty" && rest.length === 0) return { field, op };
  const v = rest.join(":");
  if (op !== "between") return { field, op, value: v };
  const ends = v.split("..");
  return { field, op, value: ends.length === 2 ? ends : v };
}

/**
 * The search in a set of URL parameters (or an older filter object with the same names). A single value reads as it always did.
 * Parameters that are not part of a search (page, orderId, ...) are left alone. The result still has to pass checkSearch;
 * `lenient` drops filter values the list does not know, as the pages did that never refused a bad link.
 */
export function searchFromParams(listKey: ListKey, view: string, raw: object, options: { lenient?: boolean } = {}): SearchInput {
  const def = listDef(listKey, view);
  if (!def) throw new SearchInputError("unknown_view", "view");
  const params = { ...raw } as Record<string, unknown>;
  // Invoices linked with ?from=&to= before issuedDate existed.
  if (listKey === "invoices" && params.issuedDate === undefined) {
    const [from = "", to = ""] = [asList(params.from)[0], asList(params.to)[0]];
    const usable = options.lenient ? `${isDate(from) ? from : ""}..${isDate(to) ? to : ""}` : `${from}..${to}`;
    if (usable !== "..") params.issuedDate = usable;
  }
  const filters: Record<string, string[]> = {};
  for (const [key, filter] of Object.entries<FilterDef>(def.filters)) {
    let values = asList(params[key]);
    if (filter.kind === "flag") values = values.some((v) => FLAG_ON.has(v)) ? ["true"] : [];
    else if (filter.kind === "enum" || filter.kind === "code" || filter.kind === "uuid") values = values.flatMap((v) => v.split(",")).filter((v) => v.trim() !== "");
    // "All" of the old single-choice menus.
    if (filter.kind === "enum") values = values.filter((v) => v !== "all");
    if (options.lenient) values = values.filter((v) => cleanValue(filter, v) !== null);
    if (values.length) filters[key] = values;
  }
  const by = asList(params.sort)[0];
  const dir = asList(params.dir)[0] ?? (by === def.defaultSort.by ? def.defaultSort.dir : "asc");
  return {
    q: asList(params.q)[0] ?? undefined,
    filters,
    rules: asList(params.rule).map(readRule) as SearchRule[],
    groupBy: asList(params.groupBy).flatMap((v) => v.split(",")).filter(Boolean),
    sort: by ? { by, dir: dir as "asc" | "desc" } : undefined,
  };
}

/** Repeated parameters become arrays, like the `searchParams` of a page. */
export function rawParams(params: URLSearchParams): RawSearchParams {
  const out: Record<string, string | string[]> = {};
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);
    out[key] = all.length > 1 ? all : all[0]!;
  }
  return out;
}

const ruleText = (r: SearchRule) => (r.op === "is_empty" ? `${r.field}:${r.op}` : `${r.field}:${r.op}:${Array.isArray(r.value) ? r.value.join("..") : r.value}`);

/** The search as URL parameters. `searchFromParams` reads back exactly this. */
export function searchToParams(listKey: ListKey, state: SearchState): URLSearchParams {
  const def = listDef(listKey, state.view);
  if (!def) throw new SearchInputError("unknown_view", "view");
  const out = new URLSearchParams();
  if (state.q) out.set("q", state.q);
  for (const [key, values] of Object.entries(state.filters)) {
    if (own(def.filters, key)?.kind === "text") values.forEach((v) => out.append(key, v));
    else out.set(key, values.join(","));
  }
  state.rules.forEach((r) => out.append("rule", ruleText(r)));
  if (state.groupBy.length) out.set("groupBy", state.groupBy.join(","));
  if (state.sort) {
    out.set("sort", state.sort.by);
    out.set("dir", state.sort.dir);
  }
  return out;
}

/** `current` with its search replaced by `state`, other parameters kept and the page number dropped. */
export function replaceSearch(current: URLSearchParams, listKey: ListKey, state: SearchState): URLSearchParams {
  const def = listDef(listKey, state.view);
  const searchKeys = new Set(["q", "rule", "groupBy", "sort", "dir", "page", ...Object.keys(def?.filters ?? {}), ...(listKey === "invoices" ? ["from", "to"] : [])]);
  const out = new URLSearchParams([...current].filter(([key]) => !searchKeys.has(key)));
  for (const [key, v] of searchToParams(listKey, state)) out.append(key, v);
  return out;
}

// ---------------------------------------------------------------------------
// Chips
// ---------------------------------------------------------------------------
/** One per filter (its values are joined with "or"), rule and grouping. `id` is stable while the chip's content is. */
export type SearchChip =
  | { id: string; kind: "q"; values: [string] }
  | { id: string; kind: "filter"; field: string; values: string[] }
  | { id: string; kind: "rule"; field: string; op: RuleOp; values: string[] }
  | { id: string; kind: "group"; field: string; bucket: DateBucket | null };

export function searchChips(state: SearchState): SearchChip[] {
  return [
    ...(state.q ? [{ id: "q", kind: "q" as const, values: [state.q] as [string] }] : []),
    ...Object.entries(state.filters).map(([field, values]) => ({ id: `filter:${field}`, kind: "filter" as const, field, values })),
    ...state.rules.map((r) => ({
      id: `rule:${ruleText(r)}`, kind: "rule" as const, field: r.field, op: r.op, values: r.value === undefined ? [] : Array.isArray(r.value) ? [...r.value] : [r.value],
    })),
    ...state.groupBy.map((entry) => ({ id: `group:${entry}`, kind: "group" as const, ...splitGroupBy(entry) })),
  ];
}

export function removeChip(state: SearchState, id: string): SearchState {
  return {
    ...state,
    q: id === "q" ? null : state.q,
    filters: Object.fromEntries(Object.entries(state.filters).filter(([field]) => id !== `filter:${field}`)),
    rules: state.rules.filter((r) => id !== `rule:${ruleText(r)}`),
    groupBy: state.groupBy.filter((entry) => id !== `group:${entry}`),
  };
}
