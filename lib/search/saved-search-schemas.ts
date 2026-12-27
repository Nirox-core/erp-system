/** Input of the favourite actions. Client-safe. What `search` may hold is checked by checkSearch for the list and the role. */
import { z } from "zod";

import { LIST_KEYS } from "./registry.ts";
import { searchInputSchema } from "./state.ts";

export const SAVED_SEARCH_NAME_MAX = 80;
export const SAVED_SEARCHES_MAX = 50;

const id = z.guid();
const name = z.string().trim().min(1, "required").max(SAVED_SEARCH_NAME_MAX, "too_long");
const expectedUpdatedAt = z.iso.datetime({ offset: true });

export const savedSearchCreateSchema = z
  .object({
    listKey: z.enum(LIST_KEYS),
    /** `main`, or the table on a page with several: leads, customers, deals, settlements, freight. */
    view: z.string().min(1).max(40).default("main"),
    name,
    search: searchInputSchema,
    isShared: z.boolean().default(false),
    isDefault: z.boolean().default(false),
  })
  .strict();
export const savedSearchUpdateSchema = z
  .object({ id, expectedUpdatedAt, name: name.optional(), search: searchInputSchema.optional(), isShared: z.boolean().optional() })
  .strict()
  .refine((v) => v.name !== undefined || v.search !== undefined || v.isShared !== undefined, { path: ["name"], message: "required" });
export const savedSearchDefaultSchema = z.object({ id, expectedUpdatedAt, isDefault: z.boolean() }).strict();
export const savedSearchDeleteSchema = z.object({ id, expectedUpdatedAt }).strict();

export type SavedSearchCreateInput = z.input<typeof savedSearchCreateSchema>;
export type SavedSearchUpdateInput = z.input<typeof savedSearchUpdateSchema>;
export type SavedSearchDefaultInput = z.input<typeof savedSearchDefaultSchema>;
export type SavedSearchDeleteInput = z.input<typeof savedSearchDeleteSchema>;
