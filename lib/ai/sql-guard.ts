/**
 * SQL guard for model-written queries. Not a filter over text: the input is tokenized, parsed into a small
 * SELECT-only syntax tree, checked name by name against the view catalog, and then PRINTED BACK from that
 * tree. Only the reprinted SQL is executed, so nothing the parser did not understand can reach Postgres.
 * Anything outside the subset (other statements, comments, casts to odd types, unknown functions, whole-row
 * references, tenant_id, SELECT *) fails to parse or resolve. Pure module.
 */
import type { AiAllowlistedView } from "../../adapters/ai/types.ts";
import { AI_VIEWS, isAiView } from "./views.ts";

export const MAX_ROWS = 200;
const MAX_LENGTH = 4000;
const MAX_TOKENS = 1200;
const MAX_DEPTH = 24;
const MAX_CTES = 6;
const MAX_JOINS = 5;
const MAX_UNIONS = 3;
const MAX_COLUMNS = 20;

export type SqlGuardResult =
  | { ok: true; sql: string; views: AiAllowlistedView[]; columns: string[]; limit: number }
  | { ok: false; kind: "rejected" | "view_forbidden"; reason: string; message: string };

class Reject extends Error {
  readonly kind: "rejected" | "view_forbidden";
  readonly reason: string;
  constructor(reason: string, message: string, kind: "rejected" | "view_forbidden" = "rejected") {
    super(message);
    this.reason = reason;
    this.kind = kind;
  }
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------
type Token = { t: "word" | "quoted" | "number" | "string" | "op" | "end"; v: string };

/** Keywords that can never be a bare name. Everything else that matters is refused by position or by the catalog. */
const RESERVED = new Set(
  ("select from where group by having order limit offset union all distinct as on join inner left right full outer cross and or not in is null true false between like ilike " +
    "case when then else end cast with recursive asc desc nulls first last exists filter over partition interval extract into for fetch window lateral natural using " +
    "insert update delete merge drop alter create truncate grant revoke copy call do set reset show lock execute prepare deallocate declare listen notify vacuum analyze " +
    "explain begin commit rollback savepoint returning values table only tablesample except intersect any some array row materialized collate current_user session_user user")
    .split(/\s+/)
);

function tokenize(input: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (/[ \t\r\n]/.test(c)) { i += 1; continue; }
    if (input.startsWith("--", i) || input.startsWith("/*", i) || input.startsWith("*/", i)) throw new Reject("comment", "Comments are not allowed");
    if (c === ";") throw new Reject("multi_statement", "Only one statement is allowed, without a semicolon");
    if (c === "$") throw new Reject("dollar_quote", "Dollar quoting and parameters are not allowed");
    if (c === "'") {
      let v = "";
      for (i += 1; ; i += 1) {
        if (i >= input.length) throw new Reject("syntax", "Unterminated text");
        if (input[i] === "'") {
          if (input[i + 1] !== "'") break;
          i += 1;
        }
        if (input[i] === "\\" || input.charCodeAt(i) < 32) throw new Reject("string", "Backslashes and control characters are not allowed in text");
        v += input[i];
      }
      i += 1;
      if (v.length > 200) throw new Reject("string", "Text is too long");
      out.push({ t: "string", v });
      continue;
    }
    if (c === '"') {
      const end = input.indexOf('"', i + 1);
      const v = end < 0 ? "" : input.slice(i + 1, end);
      if (!/^[A-Za-z_][A-Za-z0-9_ %()-]{0,59}$/.test(v) || input[end + 1] === '"') throw new Reject("identifier", "Unsupported quoted name");
      out.push({ t: "quoted", v });
      i = end + 1;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i, i + 70))?.[0];
    if (word) {
      // E'..', U&'..', B'..', X'..', N'..': prefixed literals change how the text is read.
      if (input[i + word.length] === "'" && /^(e|u|b|x|n)$/i.test(word)) throw new Reject("string", "Prefixed text literals are not allowed");
      if (word.length > 63) throw new Reject("identifier", "Name is too long");
      out.push({ t: "word", v: word.toLowerCase() });
      i += word.length;
      continue;
    }
    const num = /^(\d{1,15}(\.\d{1,10})?|\.\d{1,10})/.exec(input.slice(i, i + 40))?.[0];
    if (num) {
      if (/[A-Za-z0-9_.]/.test(input[i + num.length] ?? "")) throw new Reject("number", "Unsupported number");
      out.push({ t: "number", v: num.startsWith(".") ? `0${num}` : num });
      i += num.length;
      continue;
    }
    const op = ["::", "<=", ">=", "<>", "!=", "(", ")", ",", ".", "+", "-", "*", "/", "%", "=", "<", ">"].find((o) => input.startsWith(o, i));
    if (!op || (op === "." && input[i + 1] === ".")) throw new Reject("character", "Unsupported character");
    out.push({ t: "op", v: op });
    i += op.length;
  }
  if (out.length > MAX_TOKENS) throw new Reject("too_complex", "The query is too long");
  out.push({ t: "end", v: "" });
  return out;
}

// ---------------------------------------------------------------------------
// Syntax tree
// ---------------------------------------------------------------------------
type Expr =
  | { k: "num" | "str" | "const"; v: string }
  | { k: "col"; rel: string | null; name: string }
  | { k: "unary"; op: "-" | "not"; e: Expr }
  | { k: "bin"; op: string; l: Expr; r: Expr }
  | { k: "isnull"; e: Expr; not: boolean }
  | { k: "in"; e: Expr; not: boolean; list: Expr[] | null; query: Query | null }
  | { k: "between"; e: Expr; not: boolean; lo: Expr; hi: Expr }
  | { k: "case"; subject: Expr | null; whens: { w: Expr; t: Expr }[]; other: Expr | null }
  | { k: "cast"; e: Expr; type: string }
  | { k: "extract"; field: string; e: Expr }
  | { k: "fn"; name: string; star: boolean; distinct: boolean; args: Expr[]; filter: Expr | null; over: { partition: Expr[]; order: OrderItem[] } | null }
  | { k: "sub"; query: Query; exists: boolean };
type OrderItem = { e: Expr; desc: boolean; nulls: "first" | "last" | null };
type Ref = { alias: string; view: AiAllowlistedView | null; cte: string | null; query: Query | null };
type Core = { distinct: boolean; items: { e: Expr; alias: string | null }[]; from: Ref; joins: { kind: string; ref: Ref; on: Expr | null }[]; where: Expr | null; group: Expr[]; having: Expr | null };
type Query = { ctes: { name: string; query: Query }[]; cores: Core[]; ops: ("union" | "union all")[]; order: OrderItem[]; limit: number | null; offset: number | null };

const AGGREGATES = new Set(["count", "sum", "avg", "min", "max"]);
/** name -> [min args, max args]. No function that builds long text, sleeps, reads files or settings. */
const SCALARS: Readonly<Record<string, readonly [number, number]>> = {
  round: [1, 2], abs: [1, 1], ceil: [1, 1], floor: [1, 1], coalesce: [1, 6], nullif: [2, 2], greatest: [1, 6], least: [1, 6],
  lower: [1, 1], upper: [1, 1], length: [1, 1], date_trunc: [2, 2], to_char: [2, 2], now: [0, 0],
};
const WINDOWS: Readonly<Record<string, readonly [number, number]>> = { row_number: [0, 0], rank: [0, 0], dense_rank: [0, 0], lag: [1, 2], lead: [1, 2] };
const TYPES = new Set(["numeric", "integer", "int", "bigint", "text", "date", "timestamptz", "boolean"]);
const FIELDS = new Set(["year", "quarter", "month", "week", "day", "dow", "hour", "epoch"]);
const INTERVAL = /^\d{1,4} (day|week|month|year|hour)s?$/i;

class Parser {
  private readonly toks: Token[];
  private pos = 0;
  private depth = 0;
  constructor(toks: Token[]) {
    this.toks = toks;
  }

  private get cur(): Token {
    return this.toks[this.pos];
  }
  private isWord(v: string, at = 0): boolean {
    const t = this.toks[this.pos + at];
    return t?.t === "word" && t.v === v;
  }
  private isOp(v: string, at = 0): boolean {
    const t = this.toks[this.pos + at];
    return t?.t === "op" && t.v === v;
  }
  private eatWord(v: string): boolean {
    if (!this.isWord(v)) return false;
    this.pos += 1;
    return true;
  }
  private eatOp(v: string): boolean {
    if (!this.isOp(v)) return false;
    this.pos += 1;
    return true;
  }
  private fail(expected: string): never {
    const t = this.cur;
    if (t.t === "word" && RESERVED.has(t.v)) throw new Reject("statement", `"${t.v.toUpperCase()}" is not allowed here (expected ${expected})`);
    throw new Reject("syntax", `Expected ${expected}${t.t === "end" ? " before the end" : ` near "${t.v.slice(0, 30)}"`}`);
  }
  private needWord(v: string): void {
    if (!this.eatWord(v)) this.fail(v.toUpperCase());
  }
  private needOp(v: string): void {
    if (!this.eatOp(v)) this.fail(`"${v}"`);
  }
  private name(what: string): string {
    const t = this.cur;
    if (t.t === "quoted" || (t.t === "word" && !RESERVED.has(t.v))) {
      this.pos += 1;
      return t.v;
    }
    return this.fail(what);
  }
  private nest<T>(fn: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) throw new Reject("too_complex", "The query is nested too deeply");
    const out = fn();
    this.depth -= 1;
    return out;
  }

  statement(): Query {
    const q = this.query();
    if (this.cur.t !== "end") this.fail("the end of the query");
    return q;
  }

  private query(): Query {
    return this.nest(() => {
      const ctes: Query["ctes"] = [];
      if (this.eatWord("with")) {
        do {
          if (ctes.length >= MAX_CTES) throw new Reject("too_complex", "Too many WITH queries");
          const name = this.name("a WITH name");
          if (isAiView(name) || ctes.some((c) => c.name === name)) throw new Reject("identifier", `"${name}" is already a name`);
          this.needWord("as");
          this.needOp("(");
          ctes.push({ name, query: this.query() });
          this.needOp(")");
        } while (this.eatOp(","));
      }
      const cores = [this.core()];
      const ops: Query["ops"] = [];
      while (this.eatWord("union")) {
        if (ops.length >= MAX_UNIONS) throw new Reject("too_complex", "Too many UNIONs");
        ops.push(this.eatWord("all") ? "union all" : "union");
        cores.push(this.core());
      }
      const order = this.eatWord("order") ? this.orderList() : [];
      let limit: number | null = null;
      let offset: number | null = null;
      for (;;) {
        if (limit === null && this.eatWord("limit")) limit = this.integer(100_000);
        else if (offset === null && this.eatWord("offset")) offset = this.integer(10_000);
        else break;
      }
      return { ctes, cores, ops, order, limit, offset };
    });
  }

  private integer(max: number): number {
    const t = this.cur;
    if (t.t !== "number" || !/^\d{1,9}$/.test(t.v)) return this.fail("a whole number");
    this.pos += 1;
    const n = Number(t.v);
    if (n > max) throw new Reject("limit", `At most ${max} is allowed`);
    return n;
  }

  private orderList(): OrderItem[] {
    this.needWord("by");
    const out: OrderItem[] = [];
    do {
      const e = this.expr();
      const desc = this.eatWord("desc") || (this.eatWord("asc") && false);
      let nulls: OrderItem["nulls"] = null;
      if (this.eatWord("nulls")) {
        if (this.eatWord("first")) nulls = "first";
        else {
          this.needWord("last");
          nulls = "last";
        }
      }
      out.push({ e, desc, nulls });
    } while (this.eatOp(","));
    return out;
  }

  private core(): Core {
    this.needWord("select");
    const distinct = this.eatWord("distinct");
    if (!distinct) this.eatWord("all");
    const items: Core["items"] = [];
    do {
      if (this.isOp("*")) throw new Reject("star", "List the columns instead of using *");
      const e = this.expr();
      let alias: string | null = null;
      if (this.eatWord("as")) alias = this.name("a column name");
      else if (this.cur.t === "quoted" || (this.cur.t === "word" && !RESERVED.has(this.cur.v))) alias = this.name("a column name");
      items.push({ e, alias });
      if (items.length > MAX_COLUMNS) throw new Reject("too_complex", `At most ${MAX_COLUMNS} columns are allowed`);
    } while (this.eatOp(","));
    this.needWord("from");
    const from = this.ref();
    const joins: Core["joins"] = [];
    for (;;) {
      let kind: string | null = null;
      if (this.eatWord("join")) kind = "join";
      else if (this.isWord("inner")) { this.pos += 1; this.needWord("join"); kind = "join"; }
      else if (this.isWord("cross")) { this.pos += 1; this.needWord("join"); kind = "cross join"; }
      else if (this.isWord("left") || this.isWord("right") || this.isWord("full")) {
        kind = `${this.cur.v} join`;
        this.pos += 1;
        this.eatWord("outer");
        this.needWord("join");
      }
      if (!kind) break;
      if (joins.length >= MAX_JOINS) throw new Reject("too_complex", "Too many joins");
      const ref = this.ref();
      let on: Expr | null = null;
      if (kind !== "cross join") {
        this.needWord("on");
        on = this.expr();
      }
      joins.push({ kind, ref, on });
    }
    const where = this.eatWord("where") ? this.expr() : null;
    const group: Expr[] = [];
    if (this.eatWord("group")) {
      this.needWord("by");
      do group.push(this.expr());
      while (this.eatOp(","));
    }
    const having = this.eatWord("having") ? this.expr() : null;
    return { distinct, items, from, joins, where, group, having };
  }

  private ref(): Ref {
    if (this.eatOp("(")) {
      const query = this.query();
      this.needOp(")");
      this.eatWord("as");
      return { alias: this.name("a name for the subquery"), view: null, cte: null, query };
    }
    let name = this.name("an analytics view");
    if (this.eatOp(".")) {
      if (name !== "public") throw new Reject("relation", `Schema "${name}" is not available`);
      name = this.name("an analytics view");
      if (!isAiView(name)) throw new Reject("relation", `"${name}" is not an analytics view`);
    }
    if (this.isOp("(")) throw new Reject("relation", "Functions cannot be used as tables");
    let alias = name;
    if (this.eatWord("as")) alias = this.name("a table alias");
    else if (this.cur.t === "quoted" || (this.cur.t === "word" && !RESERVED.has(this.cur.v))) alias = this.name("a table alias");
    return isAiView(name) ? { alias, view: name, cte: null, query: null } : { alias, view: null, cte: name, query: null };
  }

  expr(): Expr {
    return this.nest(() => {
      let l = this.and();
      while (this.eatWord("or")) l = { k: "bin", op: "or", l, r: this.and() };
      return l;
    });
  }
  private and(): Expr {
    let l = this.not();
    while (this.eatWord("and")) l = { k: "bin", op: "and", l, r: this.not() };
    return l;
  }
  private not(): Expr {
    if (this.eatWord("not")) return this.nest(() => ({ k: "unary", op: "not", e: this.not() }) as Expr);
    return this.comparison();
  }
  private comparison(): Expr {
    const l = this.additive();
    const t = this.cur;
    if (t.t === "op" && ["=", "<>", "!=", "<", ">", "<=", ">="].includes(t.v)) {
      this.pos += 1;
      return { k: "bin", op: t.v === "!=" ? "<>" : t.v, l, r: this.additive() };
    }
    if (this.eatWord("is")) {
      const not = this.eatWord("not");
      if (this.eatWord("null")) return { k: "isnull", e: l, not };
      if (this.isWord("true") || this.isWord("false")) {
        const v = this.cur.v;
        this.pos += 1;
        return { k: "bin", op: not ? "is not" : "is", l, r: { k: "const", v } };
      }
      return this.fail("NULL, TRUE or FALSE");
    }
    const not = this.isWord("not") && (this.isWord("in", 1) || this.isWord("between", 1) || this.isWord("like", 1) || this.isWord("ilike", 1));
    if (not) this.pos += 1;
    if (this.eatWord("in")) {
      this.needOp("(");
      if (this.isWord("select") || this.isWord("with")) {
        const query = this.query();
        this.needOp(")");
        return { k: "in", e: l, not, list: null, query };
      }
      const list: Expr[] = [];
      do list.push(this.expr());
      while (this.eatOp(","));
      this.needOp(")");
      return { k: "in", e: l, not, list, query: null };
    }
    if (this.eatWord("between")) {
      const lo = this.additive();
      this.needWord("and");
      return { k: "between", e: l, not, lo, hi: this.additive() };
    }
    if (this.isWord("like") || this.isWord("ilike")) {
      const op = this.cur.v;
      this.pos += 1;
      if (this.cur.t !== "string") return this.fail("a text pattern");
      return { k: "bin", op: not ? `not ${op}` : op, l, r: this.additive() };
    }
    return l;
  }
  private additive(): Expr {
    let l = this.multiplicative();
    while (this.isOp("+") || this.isOp("-")) {
      const op = this.cur.v;
      this.pos += 1;
      l = { k: "bin", op, l, r: this.multiplicative() };
    }
    return l;
  }
  private multiplicative(): Expr {
    let l = this.unary();
    while (this.isOp("*") || this.isOp("/") || this.isOp("%")) {
      const op = this.cur.v;
      this.pos += 1;
      l = { k: "bin", op, l, r: this.unary() };
    }
    return l;
  }
  private unary(): Expr {
    if (this.eatOp("-")) return this.nest(() => ({ k: "unary", op: "-", e: this.unary() }) as Expr);
    this.eatOp("+");
    let e = this.primary();
    while (this.eatOp("::")) e = { k: "cast", e, type: this.type() };
    return e;
  }
  private type(): string {
    const t = this.cur;
    if (t.t !== "word" || !TYPES.has(t.v)) throw new Reject("cast", "That type conversion is not allowed");
    this.pos += 1;
    if (t.v !== "numeric" || !this.eatOp("(")) return t.v;
    const p = this.integer(30);
    const s = this.eatOp(",") ? this.integer(10) : 0;
    this.needOp(")");
    return `numeric(${p}, ${s})`;
  }

  private primary(): Expr {
    const t = this.cur;
    if (t.t === "number") { this.pos += 1; return { k: "num", v: t.v }; }
    if (t.t === "string") { this.pos += 1; return { k: "str", v: t.v }; }
    if (this.eatOp("(")) {
      const sub = this.isWord("select") || this.isWord("with");
      const e: Expr = sub ? { k: "sub", query: this.query(), exists: false } : this.expr();
      this.needOp(")");
      return e;
    }
    if (t.t === "word") {
      if (["null", "true", "false"].includes(t.v)) { this.pos += 1; return { k: "const", v: t.v }; }
      if (t.v === "current_date") { this.pos += 1; return { k: "const", v: t.v }; }
      if (t.v === "interval") {
        this.pos += 1;
        const s = this.cur;
        if (s.t !== "string" || !INTERVAL.test(s.v)) throw new Reject("interval", "Unsupported interval");
        this.pos += 1;
        return { k: "const", v: `interval '${s.v.toLowerCase()}'` };
      }
      if (t.v === "case") return this.nest(() => this.caseExpr());
      if (t.v === "cast") {
        this.pos += 1;
        this.needOp("(");
        const e = this.expr();
        this.needWord("as");
        const type = this.type();
        this.needOp(")");
        return { k: "cast", e, type };
      }
      if (t.v === "extract") {
        this.pos += 1;
        this.needOp("(");
        const f = this.cur;
        if (f.t !== "word" || !FIELDS.has(f.v)) throw new Reject("function", "Unsupported EXTRACT field");
        this.pos += 1;
        this.needWord("from");
        const e = this.expr();
        this.needOp(")");
        return { k: "extract", field: f.v, e };
      }
      if (t.v === "exists") {
        this.pos += 1;
        this.needOp("(");
        const query = this.query();
        this.needOp(")");
        return { k: "sub", query, exists: true };
      }
    }
    if (t.t === "word" && this.isOp("(", 1)) return this.nest(() => this.call());
    const name = this.name("a column or value");
    if (!this.eatOp(".")) return { k: "col", rel: null, name };
    if (this.isOp("*")) throw new Reject("star", "List the columns instead of using *");
    const col = this.name("a column");
    if (this.isOp(".") || this.isOp("(")) throw new Reject("identifier", "Schema-qualified names are not allowed here");
    return { k: "col", rel: name, name: col };
  }

  private caseExpr(): Expr {
    this.needWord("case");
    const subject = this.isWord("when") ? null : this.expr();
    const whens: { w: Expr; t: Expr }[] = [];
    while (this.eatWord("when")) {
      const w = this.expr();
      this.needWord("then");
      whens.push({ w, t: this.expr() });
    }
    if (whens.length === 0) this.fail("WHEN");
    const other = this.eatWord("else") ? this.expr() : null;
    this.needWord("end");
    return { k: "case", subject, whens, other };
  }

  private call(): Expr {
    const name = this.cur.v;
    const isAgg = AGGREGATES.has(name);
    const arity = isAgg ? ([1, 1] as const) : Object.hasOwn(SCALARS, name) ? SCALARS[name] : Object.hasOwn(WINDOWS, name) ? WINDOWS[name] : null;
    if (!arity) {
      if (RESERVED.has(name)) this.fail("a column or value");
      throw new Reject("function", `Function "${name.slice(0, 40)}" is not allowed`);
    }
    this.pos += 1;
    this.needOp("(");
    let star = false;
    let distinct = false;
    const args: Expr[] = [];
    if (name === "count" && this.eatOp("*")) star = true;
    else if (!this.isOp(")")) {
      distinct = isAgg && this.eatWord("distinct");
      do args.push(this.expr());
      while (this.eatOp(","));
    }
    this.needOp(")");
    if (!star && (args.length < arity[0] || args.length > arity[1])) throw new Reject("function", `Wrong number of arguments for ${name}`);
    let filter: Expr | null = null;
    if (isAgg && this.eatWord("filter")) {
      this.needOp("(");
      this.needWord("where");
      filter = this.expr();
      this.needOp(")");
    }
    let over: { partition: Expr[]; order: OrderItem[] } | null = null;
    if ((isAgg || Object.hasOwn(WINDOWS, name)) && this.eatWord("over")) {
      this.needOp("(");
      const partition: Expr[] = [];
      if (this.eatWord("partition")) {
        this.needWord("by");
        do partition.push(this.expr());
        while (this.eatOp(","));
      }
      over = { partition, order: this.eatWord("order") ? this.orderList() : [] };
      this.needOp(")");
    }
    if (Object.hasOwn(WINDOWS, name) && !over) this.fail("OVER");
    return { k: "fn", name, star, distinct, args, filter, over };
  }
}

// ---------------------------------------------------------------------------
// Name resolution
// ---------------------------------------------------------------------------
// Must agree with Postgres: a name accepted here that is no column there falls back to a table alias, which is the whole row.
type Scope = { rels: Map<string, ReadonlySet<string>>; parent: Scope | null };

class Resolver {
  readonly views = new Set<AiAllowlistedView>();
  private readonly allowed: ReadonlySet<string>;
  constructor(allowed: readonly AiAllowlistedView[]) {
    this.allowed = new Set(allowed);
  }

  query(q: Query, outerCtes: ReadonlyMap<string, ReadonlySet<string>>, parent: Scope | null): string[] {
    const ctes = new Map(outerCtes);
    for (const c of q.ctes) ctes.set(c.name, new Set(this.query(c.query, ctes, parent)));
    let names: string[] = [];
    let last: Scope | null = null;
    q.cores.forEach((core, i) => {
      const r = this.core(core, ctes, parent);
      if (i === 0) names = r.names;
      else if (r.names.length !== names.length) throw new Reject("union", "UNION parts need the same number of columns");
      last = r.scope;
    });
    // After UNION only output names are visible; otherwise input columns are too.
    const scope: Scope = { rels: q.cores.length === 1 ? (last as unknown as Scope).rels : new Map(), parent };
    for (const o of q.order) this.sortKey(o.e, new Set(names), scope, ctes);
    return names;
  }

  private core(core: Core, ctes: ReadonlyMap<string, ReadonlySet<string>>, parent: Scope | null): { names: string[]; scope: Scope } {
    const rels = new Map<string, ReadonlySet<string>>();
    const add = (ref: Ref) => {
      if (rels.has(ref.alias)) throw new Reject("identifier", `Table name "${ref.alias}" is used twice`);
      if (ref.query) rels.set(ref.alias, new Set(this.query(ref.query, ctes, null)));
      else if (ref.view) {
        if (!this.allowed.has(ref.view)) throw new Reject(ref.view, `Your role cannot query ${ref.view}`, "view_forbidden");
        this.views.add(ref.view);
        rels.set(ref.alias, new Set(Object.keys(AI_VIEWS[ref.view].columns)));
      } else {
        const cte = ctes.get(ref.cte as string);
        if (!cte) throw new Reject("relation", `"${String(ref.cte).slice(0, 63)}" is not an analytics view`);
        rels.set(ref.alias, cte);
      }
    };
    add(core.from);
    const scope: Scope = { rels, parent };
    for (const j of core.joins) {
      add(j.ref);
      if (j.on) this.expr(j.on, scope, ctes);
    }
    const names = core.items.map((it) => {
      this.expr(it.e, scope, ctes);
      return it.alias ?? (it.e.k === "col" ? it.e.name : it.e.k === "fn" ? it.e.name : "?column?");
    });
    if (core.where) this.expr(core.where, scope, ctes);
    const aliases = new Set(core.items.map((i) => i.alias).filter((a): a is string => a !== null));
    for (const g of core.group) this.sortKey(g, aliases, scope, ctes);
    if (core.having) this.expr(core.having, scope, ctes);
    return { names, scope };
  }

  /** ORDER BY / GROUP BY item: an output name counts only when it is the whole item, never inside an expression. */
  private sortKey(e: Expr, outputs: ReadonlySet<string>, scope: Scope, ctes: ReadonlyMap<string, ReadonlySet<string>>): void {
    if (e.k === "col" && e.rel === null && outputs.has(e.name)) return;
    this.expr(e, scope, ctes);
  }

  private column(e: { rel: string | null; name: string }, scope: Scope): void {
    for (let s: Scope | null = scope; s; s = s.parent) {
      if (e.rel !== null) {
        const cols = s.rels.get(e.rel);
        if (cols) {
          if (cols.has(e.name)) return;
          break;
        }
      } else if ([...s.rels.values()].some((c) => c.has(e.name))) return;
    }
    throw new Reject("column", `Unknown column "${(e.rel ? `${e.rel}.` : "") + e.name}"`);
  }

  private expr(e: Expr, scope: Scope, ctes: ReadonlyMap<string, ReadonlySet<string>>): void {
    const go = (x: Expr | null) => { if (x) this.expr(x, scope, ctes); };
    switch (e.k) {
      case "num": case "str": case "const": return;
      case "col": return this.column(e, scope);
      case "unary": case "isnull": case "cast": case "extract": return go(e.e);
      case "bin": go(e.l); return go(e.r);
      case "in":
        go(e.e);
        e.list?.forEach(go);
        if (e.query) this.query(e.query, ctes, scope);
        return;
      case "between": go(e.e); go(e.lo); return go(e.hi);
      case "case":
        go(e.subject);
        e.whens.forEach((w) => { go(w.w); go(w.t); });
        return go(e.other);
      case "fn":
        e.args.forEach(go);
        go(e.filter);
        e.over?.partition.forEach(go);
        e.over?.order.forEach((o) => go(o.e));
        return;
      case "sub": this.query(e.query, ctes, scope); return;
    }
  }
}

// ---------------------------------------------------------------------------
// Printer: the only producer of executable SQL
// ---------------------------------------------------------------------------
const KNOWN = new Set(Object.values(AI_VIEWS).flatMap((v) => Object.keys(v.columns)));
/** Every name is quoted unless it is a catalog column, so no alias can turn into a keyword. */
const id = (n: string) => (KNOWN.has(n) ? n : `"${n}"`);
const list = (es: Expr[]) => es.map(print).join(", ");
const orderBy = (o: OrderItem[]) => o.map((x) => `${print(x.e)}${x.desc ? " desc" : ""}${x.nulls ? ` nulls ${x.nulls}` : ""}`).join(", ");

function print(e: Expr): string {
  switch (e.k) {
    case "num": case "const": return e.v;
    case "str": return `'${e.v.replace(/'/g, "''")}'`;
    case "col": return e.rel ? `${id(e.rel)}.${id(e.name)}` : id(e.name);
    case "unary": return e.op === "not" ? `(not ${print(e.e)})` : `(- ${print(e.e)})`;
    case "bin": return `(${print(e.l)} ${e.op} ${print(e.r)})`;
    case "isnull": return `(${print(e.e)} is ${e.not ? "not " : ""}null)`;
    case "in": return `(${print(e.e)} ${e.not ? "not " : ""}in (${e.query ? printQuery(e.query, null) : list(e.list ?? [])}))`;
    case "between": return `(${print(e.e)} ${e.not ? "not " : ""}between ${print(e.lo)} and ${print(e.hi)})`;
    case "case":
      return `case${e.subject ? ` ${print(e.subject)}` : ""}${e.whens.map((w) => ` when ${print(w.w)} then ${print(w.t)}`).join("")}${e.other ? ` else ${print(e.other)}` : ""} end`;
    case "cast": return `cast(${print(e.e)} as ${e.type})`;
    case "extract": return `extract(${e.field} from ${print(e.e)})`;
    case "sub": return `${e.exists ? "exists " : ""}(${printQuery(e.query, null)})`;
    case "fn": {
      const over = e.over
        ? ` over (${[e.over.partition.length ? `partition by ${list(e.over.partition)}` : "", e.over.order.length ? `order by ${orderBy(e.over.order)}` : ""].filter(Boolean).join(" ")})`
        : "";
      return `${e.name}(${e.star ? "*" : `${e.distinct ? "distinct " : ""}${list(e.args)}`})${e.filter ? ` filter (where ${print(e.filter)})` : ""}${over}`;
    }
  }
}

function printRef(r: Ref): string {
  if (r.query) return `(${printQuery(r.query, null)}) as ${id(r.alias)}`;
  const name = r.view ? `public.${r.view}` : id(r.cte as string);
  return r.view === r.alias || r.cte === r.alias ? name : `${name} as ${id(r.alias)}`;
}

function printQuery(q: Query, forcedLimit: number | null): string {
  const cores = q.cores.map((c) => {
    const joins = c.joins.map((j) => ` ${j.kind} ${printRef(j.ref)}${j.on ? ` on ${print(j.on)}` : ""}`).join("");
    return `select ${c.distinct ? "distinct " : ""}${c.items.map((i) => `${print(i.e)}${i.alias ? ` as "${i.alias}"` : ""}`).join(", ")} from ${printRef(c.from)}${joins}` +
      `${c.where ? ` where ${print(c.where)}` : ""}${c.group.length ? ` group by ${list(c.group)}` : ""}${c.having ? ` having ${print(c.having)}` : ""}`;
  });
  const limit = forcedLimit ?? q.limit;
  return `${q.ctes.length ? `with ${q.ctes.map((c) => `${id(c.name)} as (${printQuery(c.query, null)})`).join(", ")} ` : ""}` +
    cores.reduce((acc, c, i) => (i === 0 ? c : `${acc} ${q.ops[i - 1]} ${c}`), "") +
    `${q.order.length ? ` order by ${orderBy(q.order)}` : ""}${limit !== null ? ` limit ${limit}` : ""}${q.offset !== null ? ` offset ${q.offset}` : ""}`;
}

/** Validates model SQL for a role's views. Success carries the canonical SQL to run, always with LIMIT <= 200. */
export function guardSql(input: string, allowed: readonly AiAllowlistedView[]): SqlGuardResult {
  try {
    if (typeof input !== "string" || input.length > MAX_LENGTH) throw new Reject("too_complex", "The query is too long");
    const ast = new Parser(tokenize(input.trim())).statement();
    const resolver = new Resolver(allowed);
    const columns = resolver.query(ast, new Map(), null);
    if (resolver.views.size === 0) throw new Reject("relation", "The query must read an analytics view");
    const limit = Math.min(ast.limit ?? MAX_ROWS, MAX_ROWS);
    return { ok: true, sql: printQuery(ast, limit), views: [...resolver.views].sort(), columns, limit };
  } catch (err) {
    if (err instanceof Reject) return { ok: false, kind: err.kind, reason: err.reason, message: err.message };
    throw err;
  }
}
