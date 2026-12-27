/**
 * Field errors of a form: path ("lines.0.quantity") -> codes. A code is a key of messages `errors.field`, optionally with
 * its limit ("number_too_small|1"). The same schemas run in the browser and on the server; this only names what they found.
 */
export type FieldErrors = Record<string, string[]>;

type Issue = { code?: string; message: string; path: readonly PropertyKey[]; minimum?: unknown; maximum?: unknown; origin?: string; format?: string; expected?: string; errors?: readonly (readonly Issue[])[] };
type SchemaResult = { success: true } | { success: false; error: { issues: readonly unknown[] } };
export type FormSchema = { safeParse: (input: unknown) => SchemaResult };

const CODE = /^[a-z][a-z0-9_]*$/;
const isBlank = (value: unknown) => value === undefined || value === null || (typeof value === "string" && value.trim() === "");

export function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  return path.reduce<unknown>((value, key) => (typeof value === "object" && value !== null ? (value as Record<PropertyKey, unknown>)[key] : undefined), input);
}

function issueCode(issue: Issue, value: unknown): string {
  // Our own cross-field rules say exactly what is wrong; every other rule on an empty field means "required".
  if (issue.code !== "custom" && isBlank(value)) return "required";
  if (CODE.test(issue.message)) return issue.message;
  const kind = issue.origin;
  if (issue.code === "too_small") {
    if (kind === "string") return `too_short|${String(issue.minimum)}`;
    if (kind === "number" || kind === "int") return `number_too_small|${String(issue.minimum)}`;
    return "required";
  }
  if (issue.code === "too_big") {
    if (kind === "string") return "too_long";
    if (kind === "number" || kind === "int") return `number_too_large|${String(issue.maximum)}`;
    return "too_many";
  }
  if (issue.code === "invalid_type") return issue.expected === "int" ? "not_whole" : issue.expected === "number" ? "invalid_decimal" : "invalid";
  if (issue.code === "invalid_format" && issue.format === "email") return "invalid_email";
  if (issue.code === "invalid_format" && issue.format === "url") return "invalid_url";
  return "invalid";
}

/** Every issue under its full path. `input` is what was validated: it tells an empty field from a wrong one. */
export function schemaErrors(schema: FormSchema, input: unknown): FieldErrors {
  const result = schema.safeParse(input);
  const errors: FieldErrors = {};
  if (result.success) return errors;
  const add = (issue: Issue, base: readonly PropertyKey[]) => {
    const path = [...base, ...issue.path];
    // A union reports each branch: the branch that got furthest (fewest problems) is the one the user meant.
    if (issue.code === "invalid_union" && issue.errors?.length) {
      const branch = [...issue.errors].filter((b) => b.length > 0).sort((a, b) => a.length - b.length)[0];
      if (branch) return branch.forEach((inner) => add(inner, path));
    }
    const code = issueCode(issue, valueAt(input, path));
    const list = (errors[path.map(String).join(".")] ??= []);
    if (!list.includes(code)) list.push(code);
  };
  (result.error.issues as readonly Issue[]).forEach((issue) => add(issue, []));
  return errors;
}

function withValue(input: unknown, path: readonly string[], value: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return value;
  if (Array.isArray(input)) return input.map((item, i) => (String(i) === key ? withValue(item, rest, value) : item));
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  return { ...record, [key]: withValue(record[key], rest, value) };
}

/**
 * The user changed `field` to `raw`: which of the shown errors are still true? `input` is what was validated last.
 * An error the schema cannot reproduce (from the server) goes once its own field is edited.
 */
export function recheckErrors({ schema, input, errors, field, raw }: { schema: FormSchema | null; input: unknown; errors: FieldErrors; field: string; raw: string | boolean }): { errors: FieldErrors; input: unknown } {
  const own = (key: string) => key === field;
  const without = Object.fromEntries(Object.entries(errors).filter(([key]) => !own(key)));
  if (!schema) return { errors: without, input };
  const path = field.split(".");
  const wasInvalid = schemaErrors(schema, input);
  // The form turns text into null / numbers before validating; try the shapes it may produce.
  const shapes: unknown[] = typeof raw === "boolean" ? [raw] : raw.trim() === "" ? [raw, null, undefined] : [raw, ...(Number.isFinite(Number(raw)) ? [Number(raw)] : [])];
  let best: { errors: FieldErrors; input: unknown } | null = null;
  for (const shape of shapes) {
    const next = withValue(input, path, shape);
    const found = schemaErrors(schema, next);
    best ??= { errors: found, input: next };
    if (!found[field]) {
      best = { errors: found, input: next };
      break;
    }
  }
  const { errors: found, input: nextInput } = best!;
  const kept: FieldErrors = {};
  for (const [key, codes] of Object.entries(errors)) {
    const now = found[key];
    if (own(key)) {
      // "invalid" is what the text of a converted value (a date, a list) looks like: leave that to the next Save.
      if (now && !now.every((code) => code === "invalid")) kept[key] = now;
    } else if (now) kept[key] = now;
    else if (!wasInvalid[key]) kept[key] = codes;
  }
  return { errors: kept, input: nextInput };
}

const camel = (key: string) => key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** Server answer -> form fields. Database refusals name their columns in snake_case. */
export function serverErrors(fieldErrors: Record<string, string[] | undefined> | undefined, isKnown: (field: string) => boolean): FieldErrors {
  const errors: FieldErrors = {};
  for (const [key, codes] of Object.entries(fieldErrors ?? {})) {
    if (!codes?.length) continue;
    const field = !isKnown(key) && isKnown(camel(key)) ? camel(key) : key;
    errors[field] = [...new Set([...(errors[field] ?? []), ...codes])];
  }
  return errors;
}

/** "lines.2.quantity" -> 3; null for a field that is not in a row ("countries.0" is one value of its field). */
export function fieldRow(field: string): number | null {
  const index = field.split(".").slice(0, -1).find((p) => /^\d+$/.test(p));
  return index === undefined ? null : Number(index) + 1;
}

/** "lines.2.quantity" -> the label of "lines.*.quantity" and row 3; without one, the label of "lines". */
export function fieldLabel(labels: Readonly<Record<string, string>>, field: string): { label: string; row: number | null } | null {
  const parts = field.split(".");
  const row = fieldRow(field);
  for (let end = parts.length; end > 0; end -= 1) {
    const path = parts.slice(0, end);
    const label = labels[path.join(".")] ?? labels[path.map((p) => (/^\d+$/.test(p) ? "*" : p)).join(".")];
    if (label) return { label, row };
  }
  return null;
}
