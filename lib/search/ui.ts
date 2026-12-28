/**
 * What the search panel does to a search, and which message names a field or value. Client-safe and pure: components/search draws it,
 * and checkSearch on the server decides again.
 */
import { can } from "../auth/rbac.ts";
import type { RawSearchParams } from "../filter-input";
import type { MembershipRole } from "../../types";
import { DATE_BUCKETS, listDef, type FieldDef, type FieldType, type FilterDef, type ListDef, type ListKey } from "./registry.ts";
import {
  checkSearch, MAX_FILTER_VALUES, MAX_GROUPS, replaceSearch, SearchForbiddenError, SearchInputError, searchToParams, splitGroupBy, toSearchInput,
  type RuleOp, type SearchProblem, type SearchRule, type SearchState,
} from "./state.ts";

/** In the URL after "Clear all": the list stays empty of filters although the user has a default favourite. */
export const SHOW_ALL = "all";
/** Parameters that choose a tab of a page and filter nothing. */
const TAB_PARAMS = new Set(["section", "segment", "view"]);

const filled = (v: string | string[] | undefined) => (Array.isArray(v) ? v.some(Boolean) : Boolean(v));

/** A list opened from the menu. Anything else in the URL (a filter, a page, an opened document) was asked for and stays as it is. */
export function isBareList(raw: RawSearchParams): boolean {
  return Object.entries(raw).every(([key, v]) => TAB_PARAMS.has(key) || !filled(v));
}

/** The URL of `state` on the page that is open: its other parameters stay, the page number and ledger cursor go. */
export function listParams(current: URLSearchParams, listKey: ListKey, state: SearchState): URLSearchParams {
  const out = replaceSearch(current, listKey, state);
  out.delete(SHOW_ALL);
  out.delete("beforeSeq");
  if (searchToParams(listKey, state).toString() === "") out.set(SHOW_ALL, "1");
  return out;
}

export const sameSearch = (listKey: ListKey, a: SearchState, b: SearchState): boolean => searchToParams(listKey, a).toString() === searchToParams(listKey, b).toString();

// ---------------------------------------------------------------------------
// What a role is offered
// ---------------------------------------------------------------------------
type Hideable = { needs?: Parameters<typeof can>[1] };
const allowed = (role: MembershipRole, def: Hideable) => !def.needs || can(role, def.needs);

export function offeredFilters(def: ListDef, role: MembershipRole): [string, FilterDef][] {
  return Object.entries(def.filters).filter(([, f]) => !f.inactive && allowed(role, f));
}
export function offeredFields(def: ListDef, role: MembershipRole): [string, FieldDef][] {
  return Object.entries(def.fields).filter(([, f]) => allowed(role, f));
}
/** `quick` get a button of their own; the others are behind "Custom group". Dates are quick by month. */
export function offeredGroups(def: ListDef, role: MembershipRole, quickValues = 5): { quick: string[]; custom: string[] } {
  const groups = Object.entries(def.groups).filter(([, g]) => allowed(role, g));
  const values = groups.filter(([, g]) => g.kind === "value").map(([key]) => key);
  const dates = groups.filter(([, g]) => g.kind === "date").map(([key]) => key);
  return {
    quick: [...values.slice(0, quickValues), ...dates.map((key) => `${key}:month`)],
    custom: [...values.slice(quickValues), ...dates.flatMap((key) => DATE_BUCKETS.filter((b) => b !== "month").map((b) => `${key}:${b}`))],
  };
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------
export function setFilter(state: SearchState, key: string, values: string[]): SearchState {
  // An existing filter keeps its place, so that its chip does not jump.
  const filters = { ...state.filters, [key]: values.slice(0, MAX_FILTER_VALUES) };
  if (!values.length) delete filters[key];
  return { ...state, filters };
}

export function toggleFilter(state: SearchState, key: string, value: string): SearchState {
  const now = state.filters[key] ?? [];
  return setFilter(state, key, now.includes(value) ? now.filter((v) => v !== value) : [...now, value]);
}

/** Turns a grouping on (as the last level) or off. A third level is not added. */
export function toggleGroup(state: SearchState, entry: string): SearchState {
  if (state.groupBy.includes(entry)) return { ...state, groupBy: state.groupBy.filter((g) => g !== entry) };
  return state.groupBy.length >= MAX_GROUPS ? state : { ...state, groupBy: [...state.groupBy, entry] };
}

export const clearSearch = (state: SearchState): SearchState => ({ ...state, q: null, filters: {}, rules: [], groupBy: [] });

/** The next order when a column header is pressed: that column rising, then falling. */
export function nextSort(def: ListDef, state: SearchState, by: string): NonNullable<SearchState["sort"]> {
  const now = state.sort ?? def.defaultSort;
  return { by, dir: now.by === by && now.dir === "asc" ? "desc" : "asc" };
}

/** The search with one more rule, or why the server would refuse it. */
export function addRule(listKey: ListKey, state: SearchState, rule: SearchRule, role: MembershipRole): { state: SearchState } | { problem: SearchProblem | "forbidden" } {
  try {
    const next = checkSearch(listKey, state.view, { ...toSearchInput(state), rules: [...state.rules, rule] }, role);
    const added = JSON.stringify(next.rules.at(-1));
    return { state: next.rules.slice(0, -1).some((r) => JSON.stringify(r) === added) ? state : next };
  } catch (err) {
    if (err instanceof SearchInputError) return { problem: err.problem };
    if (err instanceof SearchForbiddenError) return { problem: "forbidden" };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
/** The two halves of the catalog and the tables of CRM and reconciliation name their fields apart. */
const scopeOf = (listKey: ListKey, view: string) => (listKey === "catalog_items" || listKey === "catalog_products" ? "catalog" : view === "main" ? listKey : view);

/** Fields whose shared name would say the wrong thing on one list. */
const OWN_FIELD_NAMES = ["orders.store", "orders.tax", "ledger.quantity", "suppliers.name", "deals.name", "customers.name", "leads.source"] as const;

/** Labels of cost figures. Their keys differ from the names of the data, so a page can be checked for leaked costs by name. */
const COST_LABELS = new Map([["costPrice", "cost_price"], ["purchaseCost", "purchase_cost"], ["extraCost", "extra_cost"], ["marginPct", "margin_pct"]]);

export function fieldMessage(listKey: ListKey, view: string, field: string): string {
  const cost = COST_LABELS.get(field);
  if (cost) return `search.costField.${cost}`;
  const own = `${scopeOf(listKey, view)}.${field}`;
  return (OWN_FIELD_NAMES as readonly string[]).includes(own) ? `search.ownField.${own.replace(".", "_")}` : `search.field.${field}`;
}

/** Where the values of a filter or grouping have their words. Most are the ones the list's badges already use. */
const VALUE_MESSAGES: Record<string, string> = {
  "orders.status": "orders.status",
  "orders.sla": "search.value.sla",
  "orders.tax": "search.value.orderTax",
  "orders.channel": "channels",
  "orders.paymentType": "orders.pay",
  "orders.paymentStatus": "search.value.paymentStatus",
  "orders.labelStatus": "search.value.labelStatus",
  "catalog.itemKind": "catalog.itemType",
  "catalog.type": "catalog.itemType",
  "catalog.kind": "search.value.kind",
  "catalog.listing": "search.value.listing",
  "catalog.tax": "search.value.tax",
  "inventory.alert": "search.value.alert",
  "ledger.movementType": "catalog.movement",
  "ledger.bucket": "search.value.bucket",
  "quotations.status": "quotations.status",
  "invoices.status": "invoices.status",
  "invoices.source": "invoices.source",
  "invoices.invoiceType": "invoices.type",
  "invoices.channel": "channels",
  "purchase_orders.status": "procurement.poStatus",
  "shipments.status": "logistics.status",
  "shipments.provider": "search.value.provider",
  "shipments.route": "search.value.route",
  "shipments.paymentMode": "orders.pay",
  "leads.status": "search.value.leadStatus",
  "leads.tag": "search.value.tag",
  "leads.source": "search.value.leadSource",
  "customers.tag": "search.value.tag",
  "deals.stage": "search.value.stage",
  "settlements.status": "reconciliation.settlementStatus",
  "settlements.channel": "channels",
  "freight.status": "reconciliation.freightStatus",
  "freight.cod": "reconciliation.codStatus",
};

/** null = the value is shown as it is (a category, a currency) or has a name from the page (a location, a person). */
export function valueMessage(listKey: ListKey, view: string, field: string, value: string): string | null {
  const base = VALUE_MESSAGES[`${scopeOf(listKey, view)}.${field}`];
  return base && /^[a-z0-9_]+$/.test(value) ? `${base}.${value}` : null;
}

export const opMessage = (type: FieldType, op: RuleOp): string => (op === "is_empty" || op === "between" ? `search.op.${op}` : `search.op.${type}_${op}`);

/** A group key of a date column is the first day of its day, week or month. */
export function formatPeriod(entry: string, key: string, locale: string): string {
  const { bucket } = splitGroupBy(entry);
  const day = new Date(`${key}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return key;
  return new Intl.DateTimeFormat(locale, bucket === "month" ? { month: "long", year: "numeric", timeZone: "UTC" } : { dateStyle: "medium", timeZone: "UTC" }).format(day);
}

/** The definition behind a page's list. The page chose the view, so a missing one is a programming error. */
export function definitionOf(listKey: ListKey, view: string): ListDef {
  const def = listDef(listKey, view);
  if (!def) throw new Error(`No list ${listKey}/${view}`);
  return def;
}
