import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/** Minimal Drizzle mirror for Phase 1 — full columns live in SQL migrations. */
export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
});