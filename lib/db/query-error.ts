import { DrizzleQueryError } from "drizzle-orm";

/**
 * Drizzle wraps driver errors in a DrizzleQueryError whose message, `query` and `params` hold the SQL text and
 * every bound value: access tokens, token hashes, sealed credentials, buyer details. Callers log errors and read
 * `code` / `constraint_name` from them, so hand back the PostgresError itself, as Drizzle did before 0.44.
 */
export function unwrapQueryError(err: unknown): unknown {
  if (!(err instanceof DrizzleQueryError)) return err;
  return err.cause ?? new Error("Database query failed");
}
