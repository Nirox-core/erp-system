import type { ActionFailure } from "../db/errors";
import { SearchForbiddenError, SearchInputError } from "./state.ts";

/** A refused search as an action answer, or null for any other error. `fieldErrors` names the part: { "rules.2": ["unknown_operator"] }. */
export function searchFailure(err: unknown): ActionFailure | null {
  if (err instanceof SearchForbiddenError) return { ok: false, error: "forbidden", detail: "search_field" };
  if (err instanceof SearchInputError) return { ok: false, error: "invalid_input", fieldErrors: { [err.path]: [err.problem] } };
  return null;
}

/** The same for downloads: 403 for a field the role may not see, 400 for a filter the list does not have. */
export function searchFailureResponse(err: unknown, headers: HeadersInit): Response | null {
  if (err instanceof SearchForbiddenError) return new Response("Forbidden", { status: 403, headers });
  if (err instanceof SearchInputError) return new Response("Invalid filters", { status: 400, headers });
  return null;
}
