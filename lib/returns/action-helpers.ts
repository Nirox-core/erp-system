import "server-only";

import type { ActionFailure } from "@/lib/db/errors";
import { ordersFailure } from "@/lib/orders/action-helpers";

const camel = (v: string) => v.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** ordersFailure() with the RPC's snake_case field names turned into the form's. */
export function returnsFailure(err: unknown, context: string): ActionFailure {
  const failure = ordersFailure(err, context);
  if (!failure.fieldErrors) return failure;
  return { ...failure, fieldErrors: Object.fromEntries(Object.entries(failure.fieldErrors).map(([k, v]) => [camel(k), v])) };
}
