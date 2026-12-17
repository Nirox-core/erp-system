import { defineConfig } from "drizzle-kit";

/**
 * `supabase/migrations/` is the single source of truth for schema. Drizzle Kit is used for
 * introspection / studio only — never `drizzle-kit push` (the TS schema is a partial mirror).
 *
 * Uses a privileged MIGRATION_DATABASE_URL, never the runtime DATABASE_URL (`app_login`, which
 * has no table rights and is rejected by lib/db if it were privileged).
 */
export default defineConfig({
  schema: "./lib/db/schema",
  out: "./drizzle",
  dialect: "postgresql",
  schemaFilter: ["public"],
  strict: true,
  verbose: true,
  dbCredentials: {
    url: process.env.MIGRATION_DATABASE_URL ?? "",
  },
});
